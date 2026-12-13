// fuck-you-sda v2 — patch set:
// 1. KV poisoning fixed: all bucket values are envelope objects { activity, lastResult, attempts }
// 2. Result processing serialized (no concurrent kv.put clobbering)
// 3. Terminal states ('กลุ่มนี้เต็มแล้ว' / 'นิสิตสมัครกิจกรรมนี้แล้ว') stop retry loops
// 4. Retry cap (MAX_ATTEMPTS) with abandoned marker
// 5. Announcement diff: each activity announced ONCE (KV 'announcedIds'), one embed per message
// 6. Duplicate summary webhook removed
// 7. Dynamic publishyear derived from activity start_date
// 8. Deep-link URL per activity instead of site root

const LOGIN_PAGE = 'https://sda.tsu.ac.th/public/login.jsp';
const ACTIVITY_LIST_PAGE = 'https://sda.tsu.ac.th/student/apply.jsp';
const APPLY_ACTIVITY_PAGE = 'https://sda.tsu.ac.th/student/services/applyActivity.jsp';
const ACTIVITY_DETAIL = 'https://sda.tsu.ac.th/student/services/activity.jsp';
const MAIN_HOST = 'https://sda.tsu.ac.th';
const REDIRECTED_TO_HOME_PAGE = MAIN_HOST + '/student/index.jsp';
const FORM_ACTION = 'เข้าสู่ระบบ';

const REGISTRATION_SPIN_THRESHOLD_MS = 5 * 60 * 1000;
const REGISTRATION_OPEN_BUFFER_MS = 1000;
const MAX_ATTEMPTS = 3;

const THAI_MONTHS = {
	'ม.ค.': 0, 'มค': 0, 'มกราคม': 0,
	'ก.พ.': 1, 'กพ': 1, 'กุมภาพันธ์': 1,
	'มี.ค.': 2, 'มีค': 2, 'มีนาคม': 2,
	'เม.ย.': 3, 'เมย': 3, 'เมษายน': 3,
	'พ.ค.': 4, 'พค': 4, 'พฤษภาคม': 4,
	'มิ.ย.': 5, 'มิย': 5, 'มิถุนายน': 5,
	'ก.ค.': 6, 'กค': 6, 'กรกฎาคม': 6,
	'ส.ค.': 7, 'สค': 7, 'สิงหาคม': 7,
	'ก.ย.': 8, 'กย': 8, 'กันยายน': 8,
	'ต.ค.': 9, 'ตค': 9, 'ตุลาคม': 9,
	'พ.ย.': 10, 'พย': 10, 'พฤศจิกายน': 10,
	'ธ.ค.': 11, 'ธค': 11, 'ธันวาคม': 11,
};
const THAILAND_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const BUDDHIST_ERA_OFFSET = 543;

function parseSdaDate(dateStr) {
	const match = dateStr && dateStr.trim().match(/^(\d{1,2})\s+(\S+)\s+(\d{4})\s+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?$/);
	if (!match) return null;
	const [, day, monthName, yearStr, hour, minute, second] = match;
	const month = THAI_MONTHS[monthName];
	if (month === undefined) return null;
	let year = parseInt(yearStr, 10);
	if (year >= 2400) year -= BUDDHIST_ERA_OFFSET;
	const utcMs =
		Date.UTC(year, month, parseInt(day, 10), parseInt(hour, 10), parseInt(minute, 10), second ? parseInt(second, 10) : 0) -
		THAILAND_UTC_OFFSET_MS;
	if (Number.isNaN(utcMs)) return null;
	return new Date(utcMs);
}

function isWithinRegistrationRange(wrapper, now = new Date()) {
	const a = wrapper && typeof wrapper === 'object' ? (wrapper.activity || wrapper) : wrapper;
	if (!a || typeof a.start_date !== 'string' || typeof a.end_date !== 'string') return true;
	const start = parseSdaDate(a.start_date);
	const end = parseSdaDate(a.end_date);
	if (!start || !end) return true; // fail open, same policy as v1
	return start.getTime() <= now.getTime() && now.getTime() <= end.getTime();
}

function findImminentActivities(wrappers, now, thresholdMs = REGISTRATION_SPIN_THRESHOLD_MS) {
	const imminent = [];
	for (const [id, wrapper] of Object.entries(wrappers)) {
		const a = wrapper && typeof wrapper === 'object' ? (wrapper.activity || wrapper) : null;
		if (!a || typeof a.start_date !== 'string') continue;
		const start = parseSdaDate(a.start_date);
		if (!start) continue;
		const waitMs = start.getTime() - now.getTime();
		if (waitMs > 0 && waitMs <= thresholdMs) imminent.push({ id, openAtMs: start.getTime() + REGISTRATION_OPEN_BUFFER_MS });
	}
	return imminent.sort((a, b) => a.openAtMs - b.openAtMs);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractJsessionid(setCookieHeader) {
	if (!setCookieHeader) return null;
	for (const part of String(setCookieHeader).split(',')) {
		const p = part.trim();
		if (p.toLowerCase().startsWith('jsessionid=')) return p.split('=')[1].split(';')[0];
	}
	return null;
}

async function loginFetch(studentId, password, proxy) {
	const getResponse = await proxy.fetch(LOGIN_PAGE);
	const initialJSESSIONID = extractJsessionid(getResponse.headers.get('set-cookie'));
	console.log('Logging in with studentId:', studentId, 'initial JSESSIONID:', initialJSESSIONID ? 'yes' : 'NO');
	const form = new URLSearchParams();
	form.append('action', FORM_ACTION);
	form.append('username', studentId);
	form.append('password', password);
	await proxy.fetch(LOGIN_PAGE, {
		method: 'POST',
		body: form,
		headers: { Cookie: `JSESSIONID=${initialJSESSIONID}` },
	});
	return { JSESSIONID: initialJSESSIONID };
}

async function verifyJsession(JSESSIONID, proxy) {
	if (!JSESSIONID) return false;
	const response = await proxy.fetch(ACTIVITY_LIST_PAGE, {
		method: 'GET',
		headers: { Cookie: `JSESSIONID=${JSESSIONID}` },
	});
	return response.status === 302 && response.headers.get('location') === REDIRECTED_TO_HOME_PAGE;
}

function getActivityListByHtml(html) {
	const activityList = [];
	const regex = /data-bs-aesID\s*=\s*["'](\d+)["']/g;
	let match;
	while ((match = regex.exec(html)) !== null) {
		activityList.push({ id: parseInt(match[1], 10) });
	}
	return activityList;
}

async function fetchWithConcurrency(tasks, limitN) {
	const queue = [...tasks];
	const runners = Array.from({ length: Math.min(limitN, queue.length) }, async () => {
		while (queue.length) {
			const t = queue.shift();
			if (t) await t();
		}
	});
	await Promise.all(runners);
}

async function getActivityList(JSESSIONID, proxy) {
	const response = await proxy.fetch(ACTIVITY_LIST_PAGE, { headers: { Cookie: `JSESSIONID=${JSESSIONID}` } });
	const activityIds = getActivityListByHtml(await response.text());
	const collected = [];
	await fetchWithConcurrency(
		activityIds.map((ai) => async () => {
			try {
				const url = `${ACTIVITY_DETAIL}?aesID=${ai.id}`;
				const detailResponse = await proxy.fetch(url, { headers: { Cookie: `JSESSIONID=${JSESSIONID}` } });
				const detail = await detailResponse.json();
				collected.push(detail);
			} catch (e) {
				console.log('detail fetch failed for', ai.id, String(e));
			}
		}),
		3,
	);
	return collected.flat().filter(Boolean);
}

function stripEnvelope(v) {
	return v && typeof v === 'object' && 'activity' in v ? v : null;
}

function makeEnvelope(activity, extra = {}) {
	return { activity: { ...activity }, lastResult: extra.lastResult ?? null, attempts: extra.attempts ?? 0, status: extra.status ?? '' };
}

// Preserve previous attempts/lastResult data across hourly scans so nothing regresses silently.
async function readJson(kv, key, fallback = {}) {
	const raw = await kv.get(key);
	if (!raw) return fallback;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? parsed : fallback;
	} catch {
		return fallback;
	}
}

async function scan(JSESSIONID, proxy, kv, discordWebhook) {
	const activities = await getActivityList(JSESSIONID, proxy);
	console.log('Scraped activities:', activities.map((a) => `${a.id}:${(a.activity || '').slice(0, 24)}`).join(', '));

	const oldPending = await readJson(kv, 'unappliedActivities');
	const nextPending = {};
	for (const a of activities) {
		const prev = stripEnvelope(oldPending[String(a.id)]) || {};
		nextPending[String(a.id)] = makeEnvelope(a, { lastResult: prev.lastResult ?? null, attempts: prev.attempts ?? 0, status: prev.status ?? '' });
	}
	await kv.put('unappliedActivities', JSON.stringify(nextPending));

	// --- announcement diff: announce ONLY ids never announced before ---
	const announced = await readJson(kv, 'announcedIds');
	let newlyAnnounced = 0;
	for (const [id, wrapper] of Object.entries(nextPending)) {
		if (announced[id]) continue;
		try {
			const res = await postOneAnnouncement(discordWebhook, wrapper.activity);
			if (res.ok) {
				announced[id] = true;
				newlyAnnounced++;
			} else {
				console.log('announce failed for', id, await res.text());
			}
		} catch (e) {
			console.log('announce threw for', id, String(e));
		}
	}
	if (newlyAnnounced > 0) await kv.put('announcedIds', JSON.stringify(announced));
	console.log(`scan done: ${activities.length} known, ${newlyAnnounced} newly announced`);
}

async function postOneAnnouncement(discordWebhook, activity) {
	return fetch(discordWebhook, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			content: 'New activity has appeared!',
			username: 'SDA Thaksin University Auto Apply',
			flags: 0,
			embeds: [buildActivityEmbed(activity)],
		}),
	});
}

function publishYearFor(activity) {
	const y = activity && typeof activity.start_date === 'string' ? parseInt(activity.start_date.trim().match(/(\d{4})/)?.[1] ?? '', 10) : NaN;
	if (!Number.isNaN(y) && y >= 2400) return String(y);
	const nowBe = new Date().getFullYear() + BUDDHIST_ERA_OFFSET;
	return String(nowBe);
}

async function applyActivity(JSESSIONID, activityId, proxy, publishYear) {
	const url = new URL(APPLY_ACTIVITY_PAGE);
	url.searchParams.append('actesID', String(activityId));
	url.searchParams.append('publishyear', publishYear);
	const response = await proxy.fetch(url, { headers: { Cookie: `JSESSIONID=${JSESSIONID}` } });
	return response.json();
}

const TERMINAL_PATTERNS = [/กลุ่มนี้เต็มแล้ว/, /^นิสิตสมัครกิจกรรมนี้แล้ว/, /สมัครกิจกรรมนี้แล้วเรียบร้อยแล้ว/];

function classifyFailure(text) {
	for (let i = 0; i < TERMINAL_PATTERNS.length; i++) if (TERMINAL_PATTERNS[i].test(text || '')) return i; // 0 full, 1/2 already-applied-like
	return -1;
}

async function applyAllActivities(JSESSIONID, proxy, kv, discordWebhook, now = new Date()) {
	const pending = await readJson(kv, 'unappliedActivities');
	const applied = await readJson(kv, 'appliedActivities');

	// candidates: never succeeded, no terminal status, under retry cap
	const candidateIds = Object.keys(pending).filter((id) => {
		if (applied[id]) return false;
		const w = stripEnvelope(pending[id]);
		if (!w) return true; // corrupted legacy entry — try applying anyway
		if (w.status && String(w.status).startsWith('terminal')) return false;
		if (w.status === 'abandoned') return false;
		if ((w.attempts ?? 0) >= MAX_ATTEMPTS) return false;
		return true;
	});

	const inRangeIds = candidateIds.filter((id) => isWithinRegistrationRange(pending[id], now));
	if (inRangeIds.length < candidateIds.length) {
		console.log(`Skipping ${candidateIds.length - inRangeIds.length} candidates outside registration window.`);
	}

	// spin when an opening is imminent (unchanged thresholds from v1)
	const imminent = findImminentActivities(Object.fromEntries(inRangeIds.map((id) => [id, pending[id]])), now);
	if (imminent.length > 0) {
		const spinMs = Math.max(imminent[imminent.length - 1].openAtMs - Date.now(), 0) + Math.floor(Math.random() * 2000);
		console.log(`${imminent.length} activities about to open: spinning ~${Math.round(spinMs / 1000)}s`);
		await sleep(spinMs);
		now = new Date();
	}

	const toApplyIds = inRangeIds.filter((id) => isWithinRegistrationRange(pending[id], now));
	if (toApplyIds.length === 0) {
		console.log('No activities within their registration window right now.');
		return;
	}

	const publishYearCache = {};
	for (const id of toApplyIds) {
		const w = pending[id];
		const act = stripEnvelope(w)?.activity || {};
		publishYearCache[id] = publishYearFor(act);
	}

	// fire requests concurrently, but process results SEQUENTIALLY (fixes KV clobber race)
	const responses = await Promise.all(
		toApplyIds.map((id) =>
			applyActivity(JSESSIONID, id, proxy, publishYearCache[id])
				.then((r) => ({ id, ok: true, r }))
				.catch((e) => ({ id, ok: false, err: String(e) })),
		),
	);

	let successCount = 0;
	let failCount = 0;
	let fullCount = 0;
	const embedsOut = [];

	for (const resp of responses) {
		const id = resp.id;
		const wrapper = pending[id];
		const activity = stripEnvelope(wrapper)?.activity || wrapper?.activity || {};

		if (!resp.ok) {
			// network-level failure: count attempt, keep pending, do NOT touch other buckets
			console.log(`apply ${id} transport error:`, resp.err);
			const w = makeEnvelope(activity, {
				attempts: (stripEnvelope(wrapper)?.attempts ?? 0) + 1,
				lastResult: { result: 'transport-error', result_text: resp.err, at: new Date().toISOString() },
			});
			pending[id] = (stripEnvelope(wrapper)?.attempts ?? 0) + 1 >= MAX_ATTEMPTS ? { ...w, status: 'abandoned' } : w;
			continue; // handled after loop via final put
		}

		const r = resp.r;
		const isSuccess = r && r.result !== 'false';

		if (isSuccess) {
			successCount++;
			applied[id] = makeEnvelope(activity, {
				lastResult: { result: r.result, result_text: r.result_text ?? '', at: new Date().toISOString() },
			}); // ← ONLY this id; NO spread poisoning
			delete pending[id];
			embedsOut.push(customContentActivityEmbed('✅ Successfully applied to activity!', activity));
		} else {
			failCount++;
			const text = (r && r.result_text) || 'unknown failure';
			const cls = classifyFailure(text);
			const prevAttempts = (stripEnvelope(wrapper)?.attempts ?? 0) + 1;
			const reachedCap = prevAttempts >= MAX_ATTEMPTS;
			if (cls >= 0) {
				fullCount += cls === 0 ? 1 : 0;
				pending[id] = makeEnvelope(activity, {
					attempts: prevAttempts,
					lastResult: { result: 'false', result_text: text, at: new Date().toISOString() },
					status: cls === 0 ? 'terminal-full' : 'terminal-already-applied',
				});
				embedsOut.push(customContentActivityEmbed(cls === 0 ? '❌ Unable to apply to activity!\n' + text : '❌ Failed to apply to activity!\n' + text + '\n(terminal: will not retry)', activity));
			} else if (reachedCap) {
				pending[id] = makeEnvelope(activity, {
					attempts: prevAttempts,
					lastResult: { result: 'false', result_text: text, at: new Date().toISOString() },
					status: 'abandoned',
				});
				embedsOut.push(customContentActivityEmbed(`❌ Failed to apply to activity!\n${text}\n(gave up after ${prevAttempts} attempts)`, activity));
			} else {
				pending[id] = makeEnvelope(activity, {
					attempts: prevAttempts,
					lastResult: { result: 'false', result_text: text, at: new Date().toISOString() },
				});
				embedsOut.push(customContentActivityEmbed('❌ Failed to apply to activity!\n' + text, activity));
			}
		}
	}

	// TWO writes total, serialized, built from single consistent state snapshots
	await kv.put('unappliedActivities', JSON.stringify(pending));
	await kv.put('appliedActivities', JSON.stringify(applied));

	for (const chunk of chunks(embedsOut, 5)) {
		try {
			const res = await fetch(discordWebhook, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...annouceNewApplyEmbedBody,
					embeds: chunk,
					content:
						'Successfully applied to ' +
						successCount +
						' activities, failed ' +
						failCount +
						', ' +
						fullCount +
						' were full.',
				}),
			});
			if (!res.ok) console.log('webhook chunk failed:', await res.text());
		} catch (e) {
			console.log('webhook chunk threw:', String(e));
		}
	}

	console.log(
		JSON.stringify({ successCount, failCount, fullCount, tried: toApplyIds }, null, 2),
	);
}

function customContentActivityEmbed(content, activity) {
	const base = buildActivityEmbed(activity);
	base.title = content + (activity.activity || '').substring(0, 100) + '...';
	return base;
}

function chunks(array, size) {
	const out = [];
	for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
	return out;
}

function buildActivityEmbed(activity) {
	if (!activity || typeof activity !== 'object') return { title: '⚠️ malformed activity entry', description: 'see worker logs' };
	const strippedDescription = typeof activity.description === 'string' ? activity.description.replace(/<[^>]*>/g, '\n') : '';
	const idSuffix = activity.id != null ? `?aesID=${activity.id}` : '';
	return {
		description: strippedDescription.substring(0, 4080),
		title: (typeof activity.activity === 'string' ? activity.activity : '').substring(0, 100),
		author: {
			name: `From: ${activity.organization ?? ''} - ${activity.unit_name ?? ''} - ${activity.sub_unit_name ?? ''}`,
			url: MAIN_HOST,
		},
		fields: [
			{ name: 'Registration Open - Close Date', value: `${activity.start_date} - ${activity.end_date}`, inline: true },
			{ name: 'Activity Date', value: `${activity.act_date}`, inline: true },
			{ name: 'Venue', value: `${activity.act_place ?? ''}`, inline: true },
			{ name: 'Activity Type', value: (typeof activity.activity_type_name === 'string' ? activity.activity_type_name.trim() : '') || 'N/A', inline: true },
			{ name: 'Group Number', value: `${activity.group_number ?? ''}`, inline: true },
			{ name: 'Total', value: `${activity.total ?? '?'}`, inline: true },
			{ name: 'Number of Applied', value: `${activity.num_apply ?? '?'}`, inline: true },
		],
		url: MAIN_HOST + '/student/services/activity.jsp' + idSuffix,
		image: activity.banner_path
			? { url: encodeURI(MAIN_HOST + '/' + String(activity.banner_path).replace(/^\//, '')) }
			: undefined,
		timestamp: new Date().toISOString(),
	};
}

const annouceNewApplyEmbedBody = {
	flags: 0,
	username: 'SDA Thaksin University Auto Apply',
};

// named exports kept for vitest specs (registration-range.spec.ts imports these)
export { parseSdaDate, isWithinRegistrationRange, findImminentActivities };

export default {
	async fetch(request, env, ctx) {
		const pending = await readJson(env.FUCK_YOU_SDA_KV, 'unappliedActivities');
		const applied = await readJson(env.FUCK_YOU_SDA_KV, 'appliedActivities');
		const announced = await readJson(env.FUCK_YOU_SDA_KV, 'announcedIds');
		return new Response(
			JSON.stringify({ ok: true, engine: 'fuck-you-sda-v2-fixed', pending: Object.keys(pending).length, applied: Object.keys(applied).length, announced: Object.keys(announced).length }, null, 2),
			{ headers: { 'content-type': 'application/json' } },
		);
	},

	async scheduled(event, env, _) {
		let jsession = { JSESSIONID: await env.FUCK_YOU_SDA_KV.get('JSESSIONID') };
		if (!(await verifyJsession(jsession.JSESSIONID, env.Proxying))) {
			jsession = await loginFetch(env.SDA_USERNAME, env.SDA_PASSWORD, env.Proxying);
			await env.FUCK_YOU_SDA_KV.put('JSESSIONID', jsession.JSESSIONID);
		}
		const runAt = new Date(event.scheduledTime);
		console.log('Cron:', event.cron, 'at', runAt.toISOString());
		if (runAt.getMinutes() === 0) {
			console.log('Hourly run: scanning + diffing announcements');
			await scan(jsession.JSESSIONID, env.Proxying, env.FUCK_YOU_SDA_KV, env.DISCORD_WEBHOOK);
		}
		await applyAllActivities(jsession.JSESSIONID, env.Proxying, env.FUCK_YOU_SDA_KV, env.DISCORD_WEBHOOK);
	},
};
