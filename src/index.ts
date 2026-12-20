import { parseSetCookie } from 'set-cookie-parser';
import pLimit from 'p-limit';

const limit = pLimit(3);

const LOGIN_PAGE = 'https://sda.tsu.ac.th/public/login.jsp';
const ACTIVITY_LIST_PAGE = 'https://sda.tsu.ac.th/student/apply.jsp';
const APPLY_ACTIVITY_PAGE = 'https://sda.tsu.ac.th/student/services/applyActivity.jsp';
const ACTIVITY_DETAIL = 'https://sda.tsu.ac.th/student/services/activity.jsp';
const MAIN_HOST = 'https://sda.tsu.ac.th';
const REDIRECTED_TO_LOGIN_PAGE = `/public/login.jsp`;
const FORM_ACTION = 'เข้าสู่ระบบ';
const OAUTH_REDIRECT_LOGIN_URL = 'https://sda.tsu.ac.th/public/oauthLogin.jsp';
const OAUTH_CALLBACK_URL = 'https://sda.tsu.ac.th/public/oauthCallback.jsp';
const OAUTH_AUTHENTICATE_URL = 'https://oauth.tsu.ac.th/login/authenticate';

const REGISTRATION_SPIN_THRESHOLD_MS = 5 * 60 * 1000;
const REGISTRATION_OPEN_BUFFER_MS = 1000;
const MAX_ATTEMPTS = 3;
const THAILAND_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const BUDDHIST_ERA_OFFSET = 543;

const DEFAULT_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
};

const THAI_MONTHS: Record<string, number> = {
	'ม.ค.': 0, มค: 0, มกราคม: 0,
	'ก.พ.': 1, กพ: 1, กุมภาพันธ์: 1,
	'มี.ค.': 2, มีค: 2, มีนาคม: 2,
	'เม.ย.': 3, เมย: 3, เมษายน: 3,
	'พ.ค.': 4, พค: 4, พฤษภาคม: 4,
	'มิ.ย.': 5, มิย: 5, มิถุนายน: 5,
	'ก.ค.': 6, กค: 6, กรกฎาคม: 6,
	'ส.ค.': 7, สค: 7, สิงหาคม: 7,
	'ก.ย.': 8, กย: 8, กันยายน: 8,
	'ต.ค.': 9, ตค: 9, ตุลาคม: 9,
	'พ.ย.': 10, พย: 10, พฤศจิกายน: 10,
	'ธ.ค.': 11, ธค: 11, ธันวาคม: 11,
};

/** SDA activity payload. Most fields are optional because this is external HTML/JSON. */
export interface Activity {
	id: number;
	activity?: string;
	description?: string;
	organization?: string;
	unit_name?: string;
	sub_unit_name?: string;
	activity_type_name?: string;
	act_place?: string;
	act_date?: string;
	start_date?: string;
	end_date?: string;
	group_number?: string | number;
	total?: number | string;
	num_apply?: number | string;
	banner_path?: string;
	[key: string]: unknown;
}

export type ActivitiesResponse = Activity[];

export interface ApplyResponse {
	id?: number | string;
	result: string;
	result_text?: string;
	[key: string]: unknown;
}

export interface ActivityResult {
	result: string;
	result_text: string;
	at: string;
}

export interface ActivityEnvelope {
	activity: Activity;
	lastResult: ActivityResult | null;
	attempts: number;
	status: '' | 'terminal-full' | 'terminal-already-applied' | 'abandoned' | string;
}

export type ActivityRecord = ActivityEnvelope | Activity | string | null;

export interface ActivityKV {
	appliedActivities: Record<string, ActivityRecord>;
	unappliedActivities: Record<string, ActivityRecord>;
	announcedIds: Record<string, boolean>;
}

export interface ImminentRegistration {
	id: string;
	openAtMs: number;
}

interface DiscordEmbedField {
	name: string;
	value: string;
	inline?: boolean;
}

interface DiscordEmbed {
	title: string;
	description?: string;
	url?: string;
	author?: { name: string; url?: string };
	fields?: DiscordEmbedField[];
	image?: { url: string };
	timestamp?: string;
}

interface ApplySuccess {
	id: string;
	ok: true;
	response: ApplyResponse;
}

interface ApplyTransportFailure {
	id: string;
	ok: false;
	error: string;
}

type ApplyOutcome = ApplySuccess | ApplyTransportFailure;

interface EnvelopeExtras {
	lastResult?: ActivityResult | null;
	attempts?: number;
	status?: ActivityEnvelope['status'];
}

function parseSdaDate(dateStr: string | undefined): Date | null {
	if (typeof dateStr !== 'string') return null;

	const match = dateStr.trim().match(
		/^(\d{1,2})\s+(\S+)\s+(\d{4})\s+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?$/,
	);
	if (!match) return null;

	const [, day, monthName, yearStr, hour, minute, second] = match;
	const month = THAI_MONTHS[monthName];
	if (month === undefined) return null;

	let year = Number.parseInt(yearStr, 10);
	if (year >= 2400) year -= BUDDHIST_ERA_OFFSET;

	const utcMs =
		Date.UTC(
			year,
			month,
			Number.parseInt(day, 10),
			Number.parseInt(hour, 10),
			Number.parseInt(minute, 10),
			second ? Number.parseInt(second, 10) : 0,
		) - THAILAND_UTC_OFFSET_MS;

	if (Number.isNaN(utcMs)) return null;
	return new Date(utcMs);
}

function getActivity(value: ActivityRecord | unknown): Activity | null {
	if (!value || typeof value !== 'object') return null;
	if ('activity' in value && value.activity && typeof value.activity === 'object') {
		return value.activity as Activity;
	}
	return value as Activity;
}

function isWithinRegistrationRange(
	value: ActivityRecord | Activity,
	now: Date = new Date(),
): boolean {
	const activity = getActivity(value);
	if (!activity || typeof activity.start_date !== 'string' || typeof activity.end_date !== 'string') {
		return true;
	}

	const start = parseSdaDate(activity.start_date);
	const end = parseSdaDate(activity.end_date);
	if (!start || !end) return true; // Preserve the old fail-open behavior.

	return start.getTime() <= now.getTime() && now.getTime() <= end.getTime();
}

function findImminentActivities(
	activities: Record<string, ActivityRecord>,
	now: Date,
	thresholdMs = REGISTRATION_SPIN_THRESHOLD_MS,
): ImminentRegistration[] {
	const imminent: ImminentRegistration[] = [];

	for (const [id, value] of Object.entries(activities)) {
		const activity = getActivity(value);
		if (!activity || typeof activity.start_date !== 'string') continue;

		const start = parseSdaDate(activity.start_date);
		if (!start) continue;

		const waitMs = start.getTime() - now.getTime();
		if (waitMs > 0 && waitMs <= thresholdMs) {
			imminent.push({
				id,
				openAtMs: start.getTime() + REGISTRATION_OPEN_BUFFER_MS,
			});
		}
	}

	return imminent.sort((a, b) => a.openAtMs - b.openAtMs);
}

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

function extractJsessionid(setCookieHeader: string | null): string | null {
	if (!setCookieHeader) return null;

	try {
		// set-cookie-parser handles cookie attributes and commas more safely than split(',').
		const parsed = parseSetCookie(setCookieHeader, { map: true });
		const cookie = parsed.JSESSIONID;
		return cookie?.value ?? null;
	} catch (error) {
		console.error('Could not parse SDA Set-Cookie header:', String(error));
		return null;
	}
}

async function loginFetch(
	studentId: string,
	password: string,
	proxy: Fetcher,
): Promise<{ JSESSIONID: string }> {
	const getResponse = await proxy.fetch(MAIN_HOST, { headers: DEFAULT_HEADERS, redirect: 'manual' });
	const initialJSESSIONID = extractJsessionid(getResponse.headers.get('set-cookie'));
	console.log("headers:", Object.fromEntries(getResponse.headers), "initialJSESSIONID:", initialJSESSIONID);
	console.log("response status:", getResponse.status, "response text:", await getResponse.text());
	if (!initialJSESSIONID) {
		throw new Error('SDA login page did not provide a JSESSIONID cookie.');
	}

	console.log('Logging in with studentId:', studentId);

	// simulating going to login
	await proxy.fetch(LOGIN_PAGE, {
		headers: {
			"Cookie": `JSESSIONID=${initialJSESSIONID}`,
			...DEFAULT_HEADERS,
		}
	});

	const oauthRedirectResponse = await proxy.fetch(OAUTH_REDIRECT_LOGIN_URL, {
		headers: {
			"Cookie": `JSESSIONID=${initialJSESSIONID}`,
			...DEFAULT_HEADERS,
		},
		redirect: "manual"
	});

	if (!oauthRedirectResponse.headers.has('location')) {
		throw new Error('SDA OAuth redirect did not provide a Location header.');
	}

	const oauthRedirectLocation = new URL(oauthRedirectResponse.headers.get('location') as string);
	const state = oauthRedirectLocation.searchParams.get('state');
	if (!state) {
		throw new Error('SDA OAuth redirect did not provide a state parameter.');
	}

	const formData = new URLSearchParams();
	formData.append('username', studentId);
	formData.append('password', password);
	formData.append('client_id', "d73f8a07127a5588c144");
	formData.append('scope', "studentcode");
	formData.append('response_type', "code");
	formData.append('redirect_uri', "https://sda.tsu.ac.th/public/oauthCallback.jsp");

	const oauthResponse = await proxy.fetch(OAUTH_AUTHENTICATE_URL, {
		method: 'POST',
		headers: {
			...DEFAULT_HEADERS,
			'Content-Type': 'application/x-www-form-urlencoded',
		},
		body: formData,
		redirect: "manual"
	});

	if (oauthResponse.status !== 200) {
		throw new Error(`SDA OAuth authentication failed: HTTP ${oauthResponse.status}, ${await oauthResponse.text()}`);
	}

	const responseJson = await oauthResponse.json();
	const code = responseJson["code"];
	const oauthCallbackUrl = new URL(OAUTH_CALLBACK_URL);
	oauthCallbackUrl.searchParams.set('scope', 'studentcode');
	oauthCallbackUrl.searchParams.set('state', state);
	oauthCallbackUrl.searchParams.set('code', code);
	const callbackResponse = await proxy.fetch(oauthCallbackUrl, {
		method: 'GET',
		headers: {
			...DEFAULT_HEADERS,
			'Cookie': `JSESSIONID=${initialJSESSIONID}`,
		},
		redirect: "manual"
	});
	const finalJSESSIONID = extractJsessionid(callbackResponse.headers.get('set-cookie'));
	if (!finalJSESSIONID) {
		throw new Error('SDA OAuth callback did not provide a JSESSIONID cookie.');
	}

	return { JSESSIONID: finalJSESSIONID };
}

async function verifyJsession(JSESSIONID: string | null, proxy: Fetcher): Promise<boolean> {
	if (!JSESSIONID) return false;

	const response = await proxy.fetch(ACTIVITY_LIST_PAGE, {
		method: 'GET',
		headers: { ...DEFAULT_HEADERS, Cookie: `JSESSIONID=${JSESSIONID}` },
	});

	return (
		response.status === 302 &&
		response.headers.get('location') === REDIRECTED_TO_LOGIN_PAGE
	);
}

function getActivityListByHtml(html: string): Array<{ id: number }> {
	const activityList: Array<{ id: number }> = [];
	const regex = /data-bs-aesID\s*=\s*["'](\d+)["']/g;
	let match: RegExpExecArray | null;

	while ((match = regex.exec(html)) !== null) {
		activityList.push({ id: Number.parseInt(match[1], 10) });
	}

	return activityList;
}

async function getActivityList(
	JSESSIONID: string,
	proxy: Fetcher,
): Promise<Activity[]> {
	const response = await proxy.fetch(ACTIVITY_LIST_PAGE, {
		method: 'GET',
		headers: { ...DEFAULT_HEADERS, Cookie: `JSESSIONID=${JSESSIONID}` },
	});



	if (!response.ok) {
		throw new Error(`SDA activity-list request failed: HTTP ${response.status}, ${await response.text()}`);
	}

	const activityIds = getActivityListByHtml(await response.text());

	const details = await Promise.all(
		activityIds.map(({ id }) =>
			limit(async (): Promise<Activity[]> => {
				try {
					const url = new URL(ACTIVITY_DETAIL);
					url.searchParams.set('aesID', String(id));

					const detailResponse = await proxy.fetch(url, {
						method: 'GET',
						headers: { ...DEFAULT_HEADERS, Cookie: `JSESSIONID=${JSESSIONID}` },
					});

					if (!detailResponse.ok) {
						throw new Error(`HTTP ${detailResponse.status}`);
					}

					const detail = (await detailResponse.json()) as Activity | Activity[];
					return Array.isArray(detail) ? detail : [detail];
				} catch (error) {
					console.error(`Activity detail fetch failed for ${id}:`, String(error));
					return [];
				}
			}),
		),
	);

	return details.flat().filter(
		(activity): activity is Activity =>
			Boolean(activity) && typeof activity.id === 'number',
	);
}

function stripEnvelope(value: ActivityRecord | unknown): ActivityEnvelope | null {
	if (!value || typeof value !== 'object' || !('activity' in value)) return null;

	const candidate = value as Partial<ActivityEnvelope>;
	if (!candidate.activity || typeof candidate.activity !== 'object') return null;

	return {
		activity: candidate.activity as Activity,
		lastResult: candidate.lastResult ?? null,
		attempts: Number.isFinite(candidate.attempts) ? Number(candidate.attempts) : 0,
		status: candidate.status ?? '',
	};
}

function makeEnvelope(activity: Activity, extra: EnvelopeExtras = {}): ActivityEnvelope {
	return {
		activity: { ...activity },
		lastResult: extra.lastResult ?? null,
		attempts: extra.attempts ?? 0,
		status: extra.status ?? '',
	};
}

async function readJson<T extends Record<string, unknown>>(
	kv: KVNamespace,
	key: string,
	fallback: T = {} as T,
): Promise<T> {
	const raw = await kv.get(key);
	if (!raw) return fallback;

	try {
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as T)
			: fallback;
	} catch {
		console.warn(`KV value "${key}" contained invalid JSON; using fallback.`);
		return fallback;
	}
}

async function scan(
	JSESSIONID: string,
	proxy: Fetcher,
	kv: KVNamespace,
	discordWebhook: string,
): Promise<void> {
	const activities = await getActivityList(JSESSIONID, proxy);
	console.log(
		'Scraped activities:',
		activities.map((a) => `${a.id}:${(a.activity ?? '').slice(0, 24)}`).join(', '),
	);

	const oldPending = await readJson<Record<string, ActivityRecord>>(kv, 'unappliedActivities');
	const nextPending: Record<string, ActivityEnvelope> = {};

	for (const activity of activities) {
		const previous = stripEnvelope(oldPending[String(activity.id)]);
		nextPending[String(activity.id)] = makeEnvelope(activity, {
			lastResult: previous?.lastResult ?? null,
			attempts: previous?.attempts ?? 0,
			status: previous?.status ?? '',
		});
	}

	await kv.put('unappliedActivities', JSON.stringify(nextPending));

	// Announce only IDs that have never been announced successfully.
	const announced = await readJson<Record<string, boolean>>(kv, 'announcedIds');
	let newlyAnnounced = 0;

	for (const [id, wrapper] of Object.entries(nextPending)) {
		if (announced[id]) continue;

		try {
			const result = await postOneAnnouncement(discordWebhook, wrapper.activity);
			if (result.ok) {
				announced[id] = true;
				newlyAnnounced++;
			} else {
				console.error(`Announcement failed for activity "${activityName(wrapper.activity)}" (${id}):`, await result.text());
			}
		} catch (error) {
			console.error(`Announcement threw for activity "${activityName(wrapper.activity)}" (${id}):`, String(error));
		}
	}

	if (newlyAnnounced > 0) {
		await kv.put('announcedIds', JSON.stringify(announced));
	}

	console.log(`Scan done: ${activities.length} known, ${newlyAnnounced} newly announced`);
}

async function postOneAnnouncement(
	discordWebhook: string,
	activity: Activity,
): Promise<Response> {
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

function publishYearFor(activity: Activity): string {
	const yearText = activity.start_date?.trim().match(/(\d{4})/)?.[1];
	const year = Number.parseInt(yearText ?? '', 10);

	if (Number.isFinite(year) && year >= 2400) return String(year);
	return String(new Date().getFullYear() + BUDDHIST_ERA_OFFSET);
}

async function applyActivity(
	JSESSIONID: string,
	activityId: string,
	proxy: Fetcher,
	publishYear: string,
): Promise<ApplyResponse> {
	const url = new URL(APPLY_ACTIVITY_PAGE);
	url.searchParams.set('actesID', activityId);
	// url.searchParams.set('publishyear', publishYear);

	const response = await proxy.fetch(url, {
		method: 'GET',
		headers: { ...DEFAULT_HEADERS, Cookie: `JSESSIONID=${JSESSIONID}` },
	});

	if (!response.ok) {
		throw new Error(`SDA apply request returned HTTP ${response.status}`);
	}

	return (await response.json()) as ApplyResponse;
}

const TERMINAL_PATTERNS: RegExp[] = [
	/กลุ่มนี้เต็มแล้ว/,
	/^นิสิตสมัครกิจกรรมนี้แล้ว/,
	/สมัครกิจกรรมนี้แล้วเรียบร้อยแล้ว/,
];

function classifyFailure(text: string): number {
	for (let index = 0; index < TERMINAL_PATTERNS.length; index++) {
		if (TERMINAL_PATTERNS[index].test(text)) return index;
	}
	return -1;
}

function activityName(activity: Activity): string {
	return activity.activity?.trim() || `Activity #${activity.id}`;
}

async function applyAllActivities(
	JSESSIONID: string,
	proxy: Fetcher,
	kv: KVNamespace,
	discordWebhook: string,
	now = new Date(),
): Promise<void> {
	const pending = await readJson<Record<string, ActivityRecord>>(kv, 'unappliedActivities');
	const applied = await readJson<Record<string, ActivityRecord>>(kv, 'appliedActivities');

	const candidateIds = Object.keys(pending).filter((id) => {
		if (applied[id]) return false;

		const envelope = stripEnvelope(pending[id]);
		if (!envelope) return true; // Legacy/raw activity entries remain eligible.
		if (envelope.status.startsWith('terminal')) return false;
		if (envelope.status === 'abandoned') return false;
		if (envelope.attempts >= MAX_ATTEMPTS) return false;

		return true;
	});

	const inRangeIds = candidateIds.filter((id) =>
		isWithinRegistrationRange(pending[id], now),
	);

	if (inRangeIds.length < candidateIds.length) {
		console.log(`Skipping ${candidateIds.length - inRangeIds.length} candidates outside registration window.`);
	}

	const imminent = findImminentActivities(
		Object.fromEntries(inRangeIds.map((id) => [id, pending[id]])),
		now,
	);

	if (imminent.length > 0) {
		const latestOpening = imminent[imminent.length - 1].openAtMs;
		const spinMs = Math.max(latestOpening - Date.now(), 0) + Math.floor(Math.random() * 2000);

		console.log(`${imminent.length} activities about to open: spinning ~${Math.round(spinMs / 1000)}s`);
		await sleep(spinMs);
		now = new Date();
	}

	const toApplyIds = inRangeIds.filter((id) =>
		isWithinRegistrationRange(pending[id], now),
	);

	if (toApplyIds.length === 0) {
		console.log('No activities within their registration window right now.');
		return;
	}

	const publishYearCache: Record<string, string> = {};
	for (const id of toApplyIds) {
		const activity = getActivity(pending[id]);
		publishYearCache[id] = publishYearFor(activity ?? { id: Number(id) });
	}

	// Requests run concurrently; KV mutations below remain sequential.
	const responses: ApplyOutcome[] = await Promise.all(
		toApplyIds.map(async (id): Promise<ApplyOutcome> => {
			try {
				const response = await applyActivity(JSESSIONID, id, proxy, publishYearCache[id]);
				return { id, ok: true, response };
			} catch (error) {
				return { id, ok: false, error: String(error) };
			}
		}),
	);

	let successCount = 0;
	let failCount = 0;
	let fullCount = 0;
	const embedsOut: DiscordEmbed[] = [];

	for (const outcome of responses) {
		const { id } = outcome;
		const original = pending[id];
		const activity = getActivity(original) ?? { id: Number(id) };
		const previousAttempts = stripEnvelope(original)?.attempts ?? 0;
		const attemptedAt = new Date().toISOString();

		if (outcome.ok === false) {
			failCount++;
			const attempts = previousAttempts + 1;
			const terminal = attempts >= MAX_ATTEMPTS;
			const message = outcome.error;

			console.error(
				`Application transport error for "${activityName(activity)}" (${id}), attempt ${attempts}/${MAX_ATTEMPTS}:`,
				message,
			);

			pending[id] = makeEnvelope(activity, {
				attempts,
				lastResult: {
					result: 'transport-error',
					result_text: message,
					at: attemptedAt,
				},
				status: terminal ? 'abandoned' : '',
			});

			embedsOut.push(
				customContentActivityEmbed(
					`❌ Application request failed${terminal ? ' (abandoned)' : ` (attempt ${attempts}/${MAX_ATTEMPTS})`}\n${message}`,
					activity,
				),
			);
			continue;
		}

		const result = outcome.response;
		const isSuccess = result.result !== 'false';

		if (isSuccess) {
			successCount++;
			applied[id] = makeEnvelope(activity, {
				lastResult: {
					result: result.result,
					result_text: result.result_text ?? '',
					at: attemptedAt,
				},
			});
			delete pending[id];

			embedsOut.push(
				customContentActivityEmbed('✅ Successfully applied to activity!', activity),
			);
			continue;
		}

		failCount++;
		const message = result.result_text || 'Unknown SDA application failure';
		const classification = classifyFailure(message);
		const attempts = previousAttempts + 1;
		const reachedCap = attempts >= MAX_ATTEMPTS;

		if (classification >= 0) {
			const isFull = classification === 0;
			if (isFull) fullCount++;

			pending[id] = makeEnvelope(activity, {
				attempts,
				lastResult: { result: 'false', result_text: message, at: attemptedAt },
				status: isFull ? 'terminal-full' : 'terminal-already-applied',
			});

			embedsOut.push(
				customContentActivityEmbed(
					isFull
						? `❌ Unable to apply: group is full\n${message}`
						: `❌ Application rejected\n${message}\n(terminal: will not retry)`,
					activity,
				),
			);
		} else if (reachedCap) {
			pending[id] = makeEnvelope(activity, {
				attempts,
				lastResult: { result: 'false', result_text: message, at: attemptedAt },
				status: 'abandoned',
			});

			embedsOut.push(
				customContentActivityEmbed(
					`❌ Application failed\n${message}\n(gave up after ${attempts} attempts)`,
					activity,
				),
			);
		} else {
			pending[id] = makeEnvelope(activity, {
				attempts,
				lastResult: { result: 'false', result_text: message, at: attemptedAt },
			});

			embedsOut.push(
				customContentActivityEmbed(
					`❌ Application failed (attempt ${attempts}/${MAX_ATTEMPTS})\n${message}`,
					activity,
				),
			);
		}
	}

	// Two consolidated KV writes avoid the old spread/overwrite race.
	await kv.put('unappliedActivities', JSON.stringify(pending));
	await kv.put('appliedActivities', JSON.stringify(applied));

	for (const chunk of chunks(embedsOut, 5)) {
		try {
			const response = await fetch(discordWebhook, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...announceNewApplyEmbedBody,
					embeds: chunk,
					content: `Successfully applied to ${successCount} activities, failed ${failCount}, ${fullCount} groups were full.`,
				}),
			});

			if (!response.ok) {
				console.error('Discord application-report webhook failed:', await response.text());
			}
		} catch (error) {
			console.error('Discord application-report webhook threw:', String(error));
		}
	}

	console.log(
		JSON.stringify({ successCount, failCount, fullCount, tried: toApplyIds }, null, 2),
	);
}

function customContentActivityEmbed(content: string, activity: Activity): DiscordEmbed {
	const name = activityName(activity);
	const title = `${content}\n${name}`;

	return {
		...buildActivityEmbed(activity),
		title: title.length > 256 ? `${title.slice(0, 253)}...` : title,
	};
}

function chunks<T>(array: T[], size: number): T[][] {
	const output: T[][] = [];
	for (let index = 0; index < array.length; index += size) {
		output.push(array.slice(index, index + size));
	}
	return output;
}

function buildActivityEmbed(activity: Activity): DiscordEmbed {
	const description =
		typeof activity.description === 'string'
			? activity.description.replace(/<[^>]*>/g, '\n')
			: '';

	const idSuffix = activity.id != null ? `?aesID=${activity.id}` : '';

	return {
		description: description.slice(0, 4080),
		title: activityName(activity).slice(0, 100),
		author: {
			name: `From: ${activity.organization ?? ''} - ${activity.unit_name ?? ''} - ${activity.sub_unit_name ?? ''}`,
			url: MAIN_HOST,
		},
		fields: [
			{
				name: 'Registration Open - Close Date',
				value: `${activity.start_date ?? 'N/A'} - ${activity.end_date ?? 'N/A'}`.slice(0, 1024),
				inline: true,
			},
			{ name: 'Activity Date', value: String(activity.act_date ?? 'N/A').slice(0, 1024), inline: true },
			{ name: 'Venue', value: String(activity.act_place ?? 'N/A').slice(0, 1024), inline: true },
			{
				name: 'Activity Type',
				value: (activity.activity_type_name?.trim() || 'N/A').slice(0, 1024),
				inline: true,
			},
			{ name: 'Group Number', value: String(activity.group_number ?? 'N/A').slice(0, 1024), inline: true },
			{ name: 'Total', value: String(activity.total ?? '?'), inline: true },
			{ name: 'Number of Applied', value: String(activity.num_apply ?? '?'), inline: true },
		],
		url: `${MAIN_HOST}/student/services/activity.jsp${idSuffix}`,
		image: activity.banner_path
			? { url: encodeURI(`${MAIN_HOST}/${String(activity.banner_path).replace(/^\//, '')}`) }
			: undefined,
		timestamp: new Date().toISOString(),
	};
}

const announceNewApplyEmbedBody = {
	flags: 0,
	username: 'SDA Thaksin University Auto Apply',
};

// Keep these exports for the existing registration-range Vitest tests.
export { parseSdaDate, isWithinRegistrationRange, findImminentActivities };

export default {
	async fetch(_request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
		let sessionId = await env.FUCK_YOU_SDA_KV.get('JSESSIONID');

		if (!(await verifyJsession(sessionId, env.Proxying))) {
			const session = await loginFetch(env.SDA_USERNAME, env.SDA_PASSWORD, env.Proxying);
			sessionId = session.JSESSIONID;
			await env.FUCK_YOU_SDA_KV.put('JSESSIONID', sessionId);
		}
		if (!sessionId) throw new Error('Unable to establish an SDA session.');

		await scan(sessionId, env.Proxying, env.FUCK_YOU_SDA_KV, env.DISCORD_WEBHOOK);

		const pending = await readJson<Record<string, ActivityRecord>>(env.FUCK_YOU_SDA_KV, 'unappliedActivities');
		const applied = await readJson<Record<string, ActivityRecord>>(env.FUCK_YOU_SDA_KV, 'appliedActivities');
		const announced = await readJson<Record<string, boolean>>(env.FUCK_YOU_SDA_KV, 'announcedIds');

		return new Response(
			JSON.stringify(
				{
					ok: true,
					engine: 'sda-tsu-automation-typed',
					pending: Object.keys(pending).length,
					applied: Object.keys(applied).length,
					announced: Object.keys(announced).length,
				},
				null,
				2,
			),
			{ headers: { 'content-type': 'application/json' } },
		);
	},

	async scheduled(event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
		let sessionId = await env.FUCK_YOU_SDA_KV.get('JSESSIONID');

		if (!(await verifyJsession(sessionId, env.Proxying))) {
			const session = await loginFetch(env.SDA_USERNAME, env.SDA_PASSWORD, env.Proxying);
			sessionId = session.JSESSIONID;
			await env.FUCK_YOU_SDA_KV.put('JSESSIONID', sessionId);
		}
		if (!sessionId) throw new Error('Unable to establish an SDA session.');

		const runAt = new Date(event.scheduledTime);
		console.log('Cron:', event.cron, 'at', runAt.toISOString());

		if (runAt.getMinutes() === 0) {
			console.log('Hourly run: scanning + diffing announcements');
			await scan(sessionId, env.Proxying, env.FUCK_YOU_SDA_KV, env.DISCORD_WEBHOOK);
		}

		await applyAllActivities(
			sessionId,
			env.Proxying,
			env.FUCK_YOU_SDA_KV,
			env.DISCORD_WEBHOOK,
		);
	},
} satisfies ExportedHandler<Env>;
