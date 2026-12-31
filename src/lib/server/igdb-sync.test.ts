import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import apicalypse from 'apicalypse';
import { game, gameName, syncState } from '#lib/server/db/schema.js';
import { createTestDatabase } from '#lib/server/test-db.js';
import type { Game as IgdbGame } from '#lib/types/igdb.js';

const testDatabase = await createTestDatabase();
const testDb = testDatabase.db;
const requestIgdb =
	mock<(endpoint: string | undefined, query: string) => IgdbGame[] | { count: number }>();
const previousSync = new Date('2026-01-01T00:00:00Z');
const now = new Date('2026-01-02T00:00:00Z');
const windowEnd = new Date(now.getTime() - 1000);

mock.module('$app/env/private', () => ({ IGDB_IMPORT_CRON: '0 0 * * *' }));
mock.module('#lib/logger.js', () => ({ error: mock(), info: mock(), warn: mock() }));
mock.module('#lib/server/db/index.js', () => ({ db: testDb }));
mock.module('#lib/server/igdb.js', () => ({
	igdb: async (query?: string) =>
		apicalypse(query, {
			adapter: async (config) => ({
				data: requestIgdb(config.url, String(config.data)),
				status: 200,
				statusText: 'OK',
				headers: {},
				config
			})
		}),
	invalidateIgdbAccessToken: mock()
}));
mock.module('#lib/server/game-search.js', () => ({
	flushGameSearchQueue: async () => 0,
	prepareGameSearch: async () => 0,
	queueGamesForSearch: mock()
}));
mock.module('#lib/server/benchmark-search.js', () => ({
	flushBenchmarkSearchQueue: async () => 0,
	queueBenchmarksForSearch: mock()
}));

const { getIgdbImportStatus, startIgdbSync } = await import('./igdb-sync');

beforeEach(() => {
	setSystemTime(now);
	requestIgdb.mockReset();
	testDb.delete(gameName).run();
	testDb.delete(game).run();
	testDb.delete(syncState).run();
	testDb.insert(syncState).values({ lastSync: previousSync }).run();
});

afterEach(() => setSystemTime());
afterAll(() => testDatabase.close());

test('shows the estimate and imports every page when the count and window change', async () => {
	const remoteGames = Array.from({ length: 501 }, (_, index) => ({
		id: (index + 1) * 2,
		name: `Game ${index + 1}`
	}));
	const expectedIds = remoteGames.map(({ id }) => id);
	let displayedEstimate: number | null | undefined;
	requestIgdb.mockImplementation((endpoint, query) => {
		if (endpoint === '/games/count') return { count: 500 };

		const afterId = Number(query.match(/\bid > (\d+);/)?.[1]);
		const page = remoteGames.filter(({ id }) => id > afterId).slice(0, 500);
		// An edit moves the first game past the sync window's upper bound.
		if (afterId === 0) {
			displayedEstimate = getIgdbImportStatus().activeImport?.estimatedTotalGames;
			remoteGames.shift();
		}
		return page;
	});

	await startIgdbSync();

	const windowFilter = `where updated_at > ${previousSync.getTime() / 1000} & updated_at <= ${windowEnd.getTime() / 1000}`;
	expect(displayedEstimate).toBe(500);
	expect(requestIgdb.mock.calls).toEqual([
		['/games/count', `${windowFilter};`],
		...[0, 1000, 1002].map<[string, string]>((id) => [
			'/games',
			expect.stringContaining(`${windowFilter} & id > ${id};`)
		])
	]);
	expect(
		testDb
			.select({ id: game.id })
			.from(game)
			.orderBy(game.id)
			.all()
			.map(({ id }) => id)
	).toEqual(expectedIds);
	expect(getIgdbImportStatus()).toMatchObject({
		lastSuccessfulImportAt: windowEnd.toISOString(),
		lastSuccessfulImportGames: 501
	});
});

test('keeps the previous checkpoint and count if a later page fails', async () => {
	testDb.update(syncState).set({ importedGames: 42 }).run();
	requestIgdb
		.mockReturnValueOnce({ count: 2 })
		.mockReturnValueOnce([{ id: 8, name: 'First game' }])
		.mockImplementationOnce(() => {
			throw Object.assign(new Error('IGDB rejected the request'), { response: { status: 400 } });
		});

	await startIgdbSync();

	expect(testDb.select({ id: game.id }).from(game).all()).toEqual([{ id: 8 }]);
	expect(getIgdbImportStatus()).toMatchObject({
		lastSuccessfulImportAt: previousSync.toISOString(),
		lastSuccessfulImportGames: 42,
		lastFailure: { failedAt: now.toISOString() }
	});
});

test('completes an import when the estimate is unavailable', async () => {
	expect(getIgdbImportStatus().lastSuccessfulImportGames).toBeNull();
	requestIgdb
		.mockImplementationOnce(() => {
			throw Object.assign(new Error('IGDB count unavailable'), { response: { status: 503 } });
		})
		.mockReturnValueOnce([{ id: 8, name: 'First game' }])
		.mockReturnValueOnce([]);

	await startIgdbSync();

	expect(getIgdbImportStatus()).toMatchObject({
		lastSuccessfulImportAt: windowEnd.toISOString(),
		lastSuccessfulImportGames: 1,
		lastFailure: null
	});
});

test('records zero games for a completed empty window', async () => {
	requestIgdb.mockReturnValueOnce({ count: 0 }).mockReturnValueOnce([]);

	await startIgdbSync();

	expect(getIgdbImportStatus()).toMatchObject({
		lastSuccessfulImportAt: windowEnd.toISOString(),
		lastSuccessfulImportGames: 0
	});
});
