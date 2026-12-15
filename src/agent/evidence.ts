export interface ToolEvidence {
	tool: string;
	text: string;
	marketDate?: string;
}

export interface PublishedBaseline {
	code: string;
	version: string;
	publishedOn: string;
	evidenceThrough: string;
	shareableSummary: string;
}

/** Optional read-only dependency. The standalone executable does not configure a provider. */
export interface PublishedBaselineReader {
	readPublished(code: string, asOf: string, signal?: AbortSignal): Promise<PublishedBaseline | undefined>;
}
