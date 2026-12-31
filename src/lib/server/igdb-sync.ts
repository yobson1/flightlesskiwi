import { error, info, warn } from '#lib/logger.js';
import { igdb, invalidateIgdbAccessToken } from '#lib/server/igdb.js';
import type { IgdbImportProgress, IgdbImportStatus } from '#lib/igdb.js';
import { igdbGamesSchema, type Game as IGDBGame } from '#lib/types/igdb.js';
import { GameSource, WebsiteCategory } from '#lib/enums/igdb.js';
import { IGDB_IMPORT_CRON, IGDB_IMPORT_TIME_ZONE } from '$app/env/private';
import { db } from '#lib/server/db/index.js';
import {
	game,
	involvedCompany,
	company,
	usedEngine,
	gameEngine,
	storeLink,
	store,
	syncState,
	gameName,
	benchmarkResult,
	STORES
} from '#lib/server/db/schema.js';
import {
	flushGameSearchQueue,
	prepareGameSearch,
	queueGamesForSearch
} from '#lib/server/game-search.js';
import {
	flushBenchmarkSearchQueue,
	queueBenchmarksForSearch
} from '#lib/server/benchmark-search.js';
import { sleep } from 'bun';
import { inArray, sql } from 'drizzle-orm';
import * as v from 'valibot';

const IGDB_FIELDS =
	'id, name, first_release_date, parent_game, version_parent, cover.image_id, external_games.external_game_source, external_games.url, websites.url, websites.type, involved_companies.developer, involved_companies.publisher, involved_companies.company.name, involved_companies.company.websites.url, game_engines.name, game_engines.url, alternative_names.name';
const IGDB_PAGE_SIZE = 500;
const IGDB_REQUEST_SPACING_MS = 250;
const INITIAL_RETRY_DELAY_MS = 1000;
const MAX_REQUEST_ATTEMPTS = 4;
const DB_WRITE_BATCH_SIZE = 200;
const httpErrorSchema = v.object({ response: v.object({ status: v.number() }) });
const gameCountSchema = v.object({ count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) });

interface IgdbImportSchedulerState {
	nextImportAt: string | null;
	activeImport: IgdbImportProgress | null;
	lastFailure: IgdbImportStatus['lastFailure'];
}

declare global {
	var flightlesskiwiIgdbImportState: IgdbImportSchedulerState | undefined;
	var flightlesskiwiIgdbSync: Promise<void> | undefined;
}
const importTimeZone = IGDB_IMPORT_TIME_ZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const importCronOptions = { tz: importTimeZone };
let importScheduler: Bun.CronJob | undefined;
let nextIgdbRequestAt = 0;

const SOURCE_TO_STORE = new Map<number, number>([
	[GameSource.steam, STORES.STEAM.id],
	[GameSource.gog, STORES.GOG.id],
	[GameSource.itch_io, STORES.ITCH.id],
	[GameSource.epic_game_store, STORES.EPIC.id]
]);

const WEBSITE_TO_STORE = new Map<number, number>([
	[WebsiteCategory.steam, STORES.STEAM.id],
	[WebsiteCategory.gog, STORES.GOG.id],
	[WebsiteCategory.itch, STORES.ITCH.id],
	[WebsiteCategory.epicgames, STORES.EPIC.id]
]);

export function seedStores() {
	db.insert(store)
		.values(Object.values(STORES))
		.onConflictDoUpdate({
			target: store.id,
			set: { name: sql`excluded.name` }
		})
		.run();
}

function extractStoreLinks(igdbGame: IGDBGame) {
	const links: Array<{ storeId: number; url: string }> = [];
	const seen = new Set<number>();

	for (const externalGame of igdbGame.external_games ?? []) {
		const storeId = SOURCE_TO_STORE.get(externalGame.external_game_source);
		if (storeId !== undefined && !seen.has(storeId) && externalGame.url) {
			links.push({ storeId, url: externalGame.url });
			seen.add(storeId);
		}
	}

	for (const website of igdbGame.websites ?? []) {
		const storeId = WEBSITE_TO_STORE.get(website.type);
		if (storeId !== undefined && !seen.has(storeId) && website.url) {
			links.push({ storeId, url: website.url });
			seen.add(storeId);
		}
	}

	return links;
}

function* chunks<T>(items: T[]) {
	for (let index = 0; index < items.length; index += DB_WRITE_BATCH_SIZE) {
		yield items.slice(index, index + DB_WRITE_BATCH_SIZE);
	}
}

function runSyncWrite<T, Identifier>(
	operation: string,
	rows: T[],
	identify: (row: T) => Identifier,
	write: () => void
) {
	try {
		write();
	} catch (cause) {
		const sample = rows.slice(0, 10).map(identify);
		const omittedRows = rows.length - sample.length;
		error(
			`IGDB sync database write failed (${operation}; ${rows.length} rows; sample=${JSON.stringify(sample)}${omittedRows > 0 ? `; ${omittedRows} more rows omitted` : ''})`,
			cause
		);
		throw cause;
	}
}

interface GameRelationship {
	id: number;
	parentGame: number | null;
	versionParent: number | null;
}

function syncGames(igdbGames: IGDBGame[]) {
	const games = new Map<number, typeof game.$inferInsert>();
	const relationships = new Map<number, GameRelationship>();
	const companies = new Map<number, typeof company.$inferInsert>();
	const engines = new Map<number, typeof gameEngine.$inferInsert>();
	const names = new Map<string, typeof gameName.$inferInsert>();
	const storeLinks = new Map<string, typeof storeLink.$inferInsert>();
	const involvedCompanies = new Map<string, typeof involvedCompany.$inferInsert>();
	const usedEngines = new Map<string, typeof usedEngine.$inferInsert>();

	for (const igdbGame of igdbGames) {
		const parentGame = igdbGame.parent_game ?? null;
		const versionParent = igdbGame.version_parent ?? null;

		games.set(igdbGame.id, {
			id: igdbGame.id,
			releaseDate: igdbGame.first_release_date
				? new Date(igdbGame.first_release_date * 1000)
				: null,
			coverImgId: igdbGame.cover?.image_id ?? null,
			// Apply self-references after every game batch has been imported.
			parentGame: null,
			versionParent: null
		});
		if (parentGame !== null || versionParent !== null) {
			relationships.set(igdbGame.id, {
				id: igdbGame.id,
				parentGame,
				versionParent
			});
		}

		names.set(`${igdbGame.id}:${igdbGame.name}`, {
			gameId: igdbGame.id,
			name: igdbGame.name,
			isPrimary: true
		});

		for (const alternativeName of igdbGame.alternative_names ?? []) {
			if (!alternativeName.name || alternativeName.name === igdbGame.name) continue;
			names.set(`${igdbGame.id}:${alternativeName.name}`, {
				gameId: igdbGame.id,
				name: alternativeName.name,
				isPrimary: false
			});
		}

		for (const link of extractStoreLinks(igdbGame)) {
			storeLinks.set(`${igdbGame.id}:${link.storeId}`, {
				gameId: igdbGame.id,
				storeId: link.storeId,
				url: link.url
			});
		}

		for (const involvement of igdbGame.involved_companies ?? []) {
			if (!involvement.company) continue;

			companies.set(involvement.company.id, {
				id: involvement.company.id,
				name: involvement.company.name,
				url: involvement.company.websites?.[0]?.url ?? null
			});
			involvedCompanies.set(`${igdbGame.id}:${involvement.company.id}`, {
				gameId: igdbGame.id,
				companyId: involvement.company.id,
				developer: involvement.developer,
				publisher: involvement.publisher
			});
		}

		for (const engine of igdbGame.game_engines ?? []) {
			engines.set(engine.id, {
				id: engine.id,
				name: engine.name,
				url: engine.url ?? null
			});
			usedEngines.set(`${igdbGame.id}:${engine.id}`, {
				gameId: igdbGame.id,
				engineId: engine.id
			});
		}
	}

	const gameRows = [...games.values()];
	const companyRows = [...companies.values()];
	const engineRows = [...engines.values()];
	const gameIds = [...games.keys()];

	db.transaction((tx) => {
		for (const rows of chunks(gameRows)) {
			runSyncWrite(
				'upserting games',
				rows,
				({ id }) => id,
				() => {
					tx.insert(game)
						.values(rows)
						.onConflictDoUpdate({
							target: game.id,
							set: {
								releaseDate: sql`excluded.release_date`,
								coverImgId: sql`excluded.cover_img_id`,
								parentGame: sql`excluded.parent_game_id`,
								versionParent: sql`excluded.version_parent_id`
							}
						})
						.run();
				}
			);
		}

		for (const rows of chunks(companyRows)) {
			runSyncWrite(
				'upserting companies',
				rows,
				({ id }) => id,
				() => {
					tx.insert(company)
						.values(rows)
						.onConflictDoUpdate({
							target: company.id,
							set: {
								name: sql`excluded.name`,
								url: sql`excluded.url`
							}
						})
						.run();
				}
			);
		}

		for (const rows of chunks(engineRows)) {
			runSyncWrite(
				'upserting game engines',
				rows,
				({ id }) => id,
				() => {
					tx.insert(gameEngine)
						.values(rows)
						.onConflictDoUpdate({
							target: gameEngine.id,
							set: {
								name: sql`excluded.name`,
								url: sql`excluded.url`
							}
						})
						.run();
				}
			);
		}

		for (const ids of chunks(gameIds)) {
			runSyncWrite(
				'deleting existing game names',
				ids,
				(id) => id,
				() => {
					tx.delete(gameName).where(inArray(gameName.gameId, ids)).run();
				}
			);
			runSyncWrite(
				'deleting existing store links',
				ids,
				(id) => id,
				() => {
					tx.delete(storeLink).where(inArray(storeLink.gameId, ids)).run();
				}
			);
			runSyncWrite(
				'deleting existing involved companies',
				ids,
				(id) => id,
				() => {
					tx.delete(involvedCompany).where(inArray(involvedCompany.gameId, ids)).run();
				}
			);
			runSyncWrite(
				'deleting existing used engines',
				ids,
				(id) => id,
				() => {
					tx.delete(usedEngine).where(inArray(usedEngine.gameId, ids)).run();
				}
			);
		}

		for (const rows of chunks([...names.values()])) {
			runSyncWrite(
				'inserting game names',
				rows,
				({ gameId, name }) => ({ gameId, name }),
				() => {
					tx.insert(gameName).values(rows).onConflictDoNothing().run();
				}
			);
		}
		for (const rows of chunks([...storeLinks.values()])) {
			runSyncWrite(
				'inserting store links',
				rows,
				({ gameId, storeId }) => ({ gameId, storeId }),
				() => {
					tx.insert(storeLink).values(rows).onConflictDoNothing().run();
				}
			);
		}
		for (const rows of chunks([...involvedCompanies.values()])) {
			runSyncWrite(
				'inserting involved companies',
				rows,
				({ gameId, companyId }) => ({ gameId, companyId }),
				() => {
					tx.insert(involvedCompany).values(rows).onConflictDoNothing().run();
				}
			);
		}
		for (const rows of chunks([...usedEngines.values()])) {
			runSyncWrite(
				'inserting used engines',
				rows,
				({ gameId, engineId }) => ({ gameId, engineId }),
				() => {
					tx.insert(usedEngine).values(rows).onConflictDoNothing().run();
				}
			);
		}
		for (const ids of chunks(gameIds)) {
			runSyncWrite(
				'queueing games for search indexing',
				ids,
				(id) => id,
				() => {
					queueGamesForSearch(ids, tx);
				}
			);

			const benchmarkIds = tx
				.select({ id: benchmarkResult.id })
				.from(benchmarkResult)
				.where(inArray(benchmarkResult.gameId, ids))
				.all()
				.map(({ id }) => id);
			runSyncWrite(
				'queueing affected benchmarks for search indexing',
				benchmarkIds,
				(id) => id,
				() => {
					queueBenchmarksForSearch(benchmarkIds, tx);
				}
			);
		}
	});

	return [...relationships.values()];
}

function syncGameRelationships(relationships: GameRelationship[]) {
	const referencedGameIds = [
		...new Set(
			relationships.flatMap(({ parentGame, versionParent }) =>
				[parentGame, versionParent].filter((id): id is number => id !== null)
			)
		)
	];
	const existingGameIds = new Set<number>();

	for (const ids of chunks(referencedGameIds)) {
		for (const { id } of db.select({ id: game.id }).from(game).where(inArray(game.id, ids)).all()) {
			existingGameIds.add(id);
		}
	}

	const unresolvedReferences: Array<{
		gameId: number;
		column: 'parentGame' | 'versionParent';
		referencedGameId: number;
	}> = [];
	const resolvedRelationships: GameRelationship[] = [];

	for (const { id, parentGame, versionParent } of relationships) {
		const resolvedParentGame =
			parentGame !== null && existingGameIds.has(parentGame) ? parentGame : null;
		const resolvedVersionParent =
			versionParent !== null && existingGameIds.has(versionParent) ? versionParent : null;

		if (parentGame !== null && resolvedParentGame === null) {
			unresolvedReferences.push({
				gameId: id,
				column: 'parentGame',
				referencedGameId: parentGame
			});
		}
		if (versionParent !== null && resolvedVersionParent === null) {
			unresolvedReferences.push({
				gameId: id,
				column: 'versionParent',
				referencedGameId: versionParent
			});
		}
		if (resolvedParentGame !== null || resolvedVersionParent !== null) {
			resolvedRelationships.push({
				id,
				parentGame: resolvedParentGame,
				versionParent: resolvedVersionParent
			});
		}
	}

	if (unresolvedReferences.length > 0) {
		const sample = unresolvedReferences.slice(0, 20);
		const omittedReferences = unresolvedReferences.length - sample.length;
		warn(
			`Left ${unresolvedReferences.length} IGDB game relationships unset because the referenced games do not exist; sample=${JSON.stringify(sample)}${omittedReferences > 0 ? `; ${omittedReferences} more references omitted` : ''}`
		);
	}

	db.transaction((tx) => {
		for (const rows of chunks(resolvedRelationships)) {
			runSyncWrite(
				'updating game relationships',
				rows,
				({ id, parentGame, versionParent }) => ({ id, parentGame, versionParent }),
				() => {
					tx.insert(game)
						.values(rows)
						.onConflictDoUpdate({
							target: game.id,
							set: {
								parentGame: sql`excluded.parent_game_id`,
								versionParent: sql`excluded.version_parent_id`
							}
						})
						.run();
				}
			);
		}

		for (const ids of chunks(resolvedRelationships.map(({ id }) => id))) {
			runSyncWrite(
				'queueing relationship updates for search indexing',
				ids,
				(id) => id,
				() => {
					queueGamesForSearch(ids, tx);
				}
			);
		}
	});

	return resolvedRelationships.length;
}

function parseHttpStatus(cause: unknown): number | undefined {
	const result = v.safeParse(httpErrorSchema, cause);
	return result.success ? result.output.response.status : undefined;
}

function shouldRetry(cause: unknown) {
	const status = parseHttpStatus(cause);
	return (
		status === undefined ||
		status === 401 ||
		status === 408 ||
		status === 425 ||
		status === 429 ||
		status >= 500
	);
}

async function requestWithRetry<T>(description: string, request: () => Promise<T>) {
	for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt++) {
		try {
			return await request();
		} catch (cause) {
			if (attempt === MAX_REQUEST_ATTEMPTS || !shouldRetry(cause)) throw cause;

			const status = parseHttpStatus(cause);
			if (status === 401) invalidateIgdbAccessToken();
			const retryDelay = INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1);
			warn(`${description} failed${status ? ` (${status})` : ''}; retrying in ${retryDelay}ms`);
			await sleep(retryDelay);
		}
	}

	throw new Error(`${description} failed`);
}

async function getRateLimitedIgdbClient(query?: string) {
	const client = await igdb(query);
	const waitMs = Math.ceil(nextIgdbRequestAt - performance.now());
	if (waitMs > 0) await sleep(waitMs);
	nextIgdbRequestAt = performance.now() + IGDB_REQUEST_SPACING_MS;
	return client;
}

async function fetchEstimatedGameCount(filter: string) {
	try {
		const client = await getRateLimitedIgdbClient(`where ${filter};`);
		const response = await client.request('/games/count');
		return v.parse(gameCountSchema, response.data).count;
	} catch (cause) {
		const status = parseHttpStatus(cause);
		if (status === 401) invalidateIgdbAccessToken();
		warn(`Could not estimate the number of updated IGDB games${status ? ` (${status})` : ''}`);
		return null;
	}
}

async function fetchGames(filter: string, afterGameId: number) {
	return requestWithRetry(`IGDB games request after ID ${afterGameId}`, async () => {
		const client = await getRateLimitedIgdbClient();
		const response = await client
			.fields(IGDB_FIELDS)
			.limit(IGDB_PAGE_SIZE)
			.sort('id', 'asc')
			.where(`${filter} & id > ${afterGameId}`)
			.request('/games');

		const result = v.safeParse(igdbGamesSchema, response.data);
		if (!result.success) {
			throw new Error(`IGDB returned an invalid response after game ID ${afterGameId}`);
		}
		if (
			!result.output.every(
				({ id }, index, games) =>
					Number.isSafeInteger(id) && id > (games[index - 1]?.id ?? afterGameId)
			)
		) {
			throw new Error(`IGDB returned games out of cursor order after game ID ${afterGameId}`);
		}
		return result.output;
	});
}

async function igdbSync(
	lastSyncTimestamp: number,
	gameSearchReady: boolean,
	progress: IgdbImportProgress
) {
	// Leave the current second open so records created while this sync starts are picked up next time.
	const syncUpperBound = Math.floor(Date.now() / 1000) - 1;
	progress.syncFrom =
		lastSyncTimestamp === 0 ? null : new Date(lastSyncTimestamp * 1000).toISOString();
	progress.syncThrough = new Date(syncUpperBound * 1000).toISOString();
	progress.phase = 'checking';
	if (syncUpperBound <= lastSyncTimestamp) return;

	const filter = `updated_at > ${lastSyncTimestamp} & updated_at <= ${syncUpperBound}`;
	const startedAt = Date.now();

	info(
		`Syncing games updated between ${new Date(lastSyncTimestamp * 1000).toISOString()} and ${new Date(syncUpperBound * 1000).toISOString()}`
	);

	progress.estimatedTotalGames = await fetchEstimatedGameCount(filter);
	let lastGameId = 0;
	let benchmarkSearchReady = true;
	const relationships = new Map<number, GameRelationship>();

	while (true) {
		const games = await fetchGames(filter, lastGameId);
		const lastGame = games.at(-1);
		// A short page can still advance the cursor. Only an empty page ends the scan.
		if (!lastGame) break;

		progress.phase = 'importing';
		for (const relationship of syncGames(games)) {
			relationships.set(relationship.id, relationship);
		}
		lastGameId = lastGame.id;
		progress.importedGames += games.length;
		info(`Imported ${progress.importedGames} games`);

		if (gameSearchReady) {
			try {
				await flushGameSearchQueue();
			} catch (cause) {
				gameSearchReady = false;
				warn('Game search indexing failed; queued games will be retried on restart', cause);
			}
		}
		if (benchmarkSearchReady) {
			try {
				const indexedBenchmarks = await flushBenchmarkSearchQueue();
				if (indexedBenchmarks > 0) {
					info(`Reindexed ${indexedBenchmarks} benchmarks affected by game updates`);
				}
			} catch (cause) {
				benchmarkSearchReady = false;
				warn(
					'Benchmark search indexing failed; queued benchmarks will be retried on restart',
					cause
				);
			}
		}
	}

	progress.phase = 'finalizing';
	const updatedRelationships = syncGameRelationships([...relationships.values()]);
	if (updatedRelationships > 0) {
		info(`Applied parent/version relationships to ${updatedRelationships} games`);
	}

	if (gameSearchReady && updatedRelationships > 0) {
		try {
			await flushGameSearchQueue();
		} catch (cause) {
			warn('Game search indexing failed; queued games will be retried on restart', cause);
		}
	}

	saveCompletedImport(syncUpperBound, progress.importedGames);
	info(
		`IGDB sync complete: ${progress.importedGames} games in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
	);
}

function saveCompletedImport(timestamp: number, importedGames: number) {
	db.transaction((tx) => {
		tx.delete(syncState).run();
		tx.insert(syncState)
			.values({ lastSync: new Date(timestamp * 1000), importedGames })
			.run();
	});
}

function getLastSync() {
	return db.select().from(syncState).get();
}

function getImportSchedulerState() {
	globalThis.flightlesskiwiIgdbImportState ??= {
		nextImportAt: null,
		activeImport: null,
		lastFailure: null
	};
	return globalThis.flightlesskiwiIgdbImportState;
}

function getNextImportAt() {
	return Bun.cron.parse(IGDB_IMPORT_CRON!, Date.now(), importCronOptions)?.toISOString() ?? null;
}

export function getIgdbImportStatus(): IgdbImportStatus {
	const state = getImportSchedulerState();
	const lastSync = getLastSync();

	return {
		schedule: IGDB_IMPORT_CRON!,
		timeZone: importTimeZone,
		nextImportAt: state.nextImportAt ?? (state.activeImport === null ? getNextImportAt() : null),
		lastSuccessfulImportAt: lastSync?.lastSync.toISOString() ?? null,
		lastSuccessfulImportGames: lastSync?.importedGames ?? null,
		activeImport: state.activeImport ? { ...state.activeImport } : null,
		lastFailure: state.lastFailure ? { ...state.lastFailure } : null
	};
}

async function syncGameSearch() {
	try {
		const indexedGames = await prepareGameSearch();
		if (indexedGames > 0) info(`Indexed ${indexedGames} games in Meilisearch`);
		return true;
	} catch (cause) {
		warn('Meilisearch is unavailable; game imports will continue and queue search updates', cause);
		return false;
	}
}

export function startIgdbSync() {
	if (globalThis.flightlesskiwiIgdbSync) return globalThis.flightlesskiwiIgdbSync;

	const state = getImportSchedulerState();
	const progress: IgdbImportProgress = {
		startedAt: new Date().toISOString(),
		syncFrom: null,
		syncThrough: null,
		phase: 'preparing',
		importedGames: 0,
		estimatedTotalGames: null
	};
	state.activeImport = progress;

	const sync = Promise.resolve()
		.then(async () => {
			const gameSearchReady = await syncGameSearch();
			const lastSyncTimestamp = Math.floor((getLastSync()?.lastSync.getTime() ?? 0) / 1000);
			await igdbSync(lastSyncTimestamp, gameSearchReady, progress);
			state.lastFailure = null;
		})
		.catch((cause) => {
			error('IGDB sync failed; the current sync window will restart from the beginning', cause);
			state.lastFailure = {
				failedAt: new Date().toISOString()
			};
		})
		.finally(() => {
			if (state.activeImport === progress) state.activeImport = null;
			if (globalThis.flightlesskiwiIgdbSync === sync) {
				globalThis.flightlesskiwiIgdbSync = undefined;
			}
		});

	globalThis.flightlesskiwiIgdbSync = sync;
	return sync;
}

export function startIgdbImportScheduler() {
	if (importScheduler) return;

	const state = getImportSchedulerState();
	state.nextImportAt = getNextImportAt();

	const runImport = async () => {
		state.nextImportAt = null;
		try {
			await startIgdbSync();
		} finally {
			state.nextImportAt = getNextImportAt();
		}
	};
	importScheduler = Bun.cron(IGDB_IMPORT_CRON!, runImport, importCronOptions).unref();

	info(
		`Scheduled IGDB imports with "${IGDB_IMPORT_CRON}" (${importTimeZone}); next import at ${state.nextImportAt}`
	);
}
