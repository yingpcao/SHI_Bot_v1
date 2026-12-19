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
	rules?: Record<string, unknown>;
}

/** 咨询扩展只读已发布摘要，来源选择与缓存由宿主管理。 */
export interface PublishedBaselineReader {
	readPublished(code: string, asOf: string, signal?: AbortSignal): Promise<PublishedBaseline | undefined>;
}
