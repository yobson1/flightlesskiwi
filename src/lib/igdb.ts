import type { ImageSize } from '#lib/types/igdb.js';

export type IgdbImportPhase = 'preparing' | 'checking' | 'importing' | 'finalizing';

export interface IgdbImportProgress {
	startedAt: string;
	syncFrom: string | null;
	syncThrough: string | null;
	phase: IgdbImportPhase;
	importedGames: number;
	estimatedTotalGames: number | null;
}

export interface IgdbImportFailure {
	failedAt: string;
}

export interface IgdbImportStatus {
	schedule: string;
	timeZone: string;
	nextImportAt: string | null;
	lastSuccessfulImportAt: string | null;
	lastSuccessfulImportGames: number | null;
	activeImport: IgdbImportProgress | null;
	lastFailure: IgdbImportFailure | null;
}

export function constructImageUrl(imageId: string, size: ImageSize): string {
	return `https://images.igdb.com/igdb/image/upload/t_${size}/${imageId}.webp`;
}
