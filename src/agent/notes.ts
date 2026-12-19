import { createHash, randomUUID } from "node:crypto";
import { STATE } from "../core/config.ts";
import { Lock, loadJson, saveJson } from "../core/storage.ts";
import type { ToolEvidence } from "./evidence.ts";

export interface ConsultationQuestion { id: string; text: string; at: string }
export interface ConsultationFact {
	quote: string; messageId: string; at: string;
	/** The actual question answered by this quote, never an inferred user statement. */
	question?: ConsultationQuestion;
}
export type ConsultationSupport = { kind: "user"; quote: string } | { kind: "tool"; tool: string; quote: string; marketDate?: string };
export interface ConsultationHypothesis { text: string; status: "unconfirmed"; at: string; supports: ConsultationSupport[] }
export interface DecisionSnapshot {
	at?: string; probability?: boolean; cash?: { year: string; id: string; revision: string; value?: string; state: string; notices?: string };
	assessment?: string;
	cashReview?: {
		condition: string; incident: boolean; period?: string; amount?: string; notices?: string[];
	};
	code: string; date: string; conclusion: string; stance?: string; watch?: string;
	price?: string; currency?: string; priceTime?: string; references: string;
	indicators?: { field: string; period: string; value: string; currency?: string }[];
}
export type ShownEvent = { source: string; title: string; published: string; firstShown: string };
export interface ConsultationRecord {
	decision?: DecisionSnapshot;
	history?: DecisionSnapshot[];
	shown?: ShownEvent[];
	code: string; revision: number; updatedAt?: string;
	facts: Record<string, ConsultationFact>;
	hypotheses: ConsultationHypothesis[];
	pendingQuestion?: ConsultationQuestion;
	lastMessageId?: string;
}
export interface ConsultationPatch {
	facts?: { key: string; quote: string }[];
	hypotheses?: { text: string; supports: ConsultationSupport[] }[];
	replyTo?: { id: string; quote: string };
	question?: string;
	resetQuote?: string;
}
interface Store { schema: 1; topics: Record<string, ConsultationRecord> }
const empty = (code: string): ConsultationRecord => ({ code, revision: 0, facts: {}, hypotheses: [] });

/** The model proposes notes and the record checks their provenance. */
export function createConsultationRecord(options: {
	scope: string; message: string; messageId?: string; time?: number; directory?: string;
}) {
	const digest = createHash("sha256").update(options.scope).digest("hex");
	const file = `${options.directory ?? STATE + "/sessions/consultations"}/${digest}.json`;
	const messageId = options.messageId ?? randomUUID();
	const at = new Date(Number.isFinite(options.time) ? options.time! : Date.now()).toISOString();
	const drafts = new Map<string, ConsultationRecord>();
	const proposedQuestions = new Set<string>();
	const consumedQuestions = new Map<string, ConsultationQuestion>();
	const read = (code: string) => structuredClone(drafts.get(code) ?? loadJson<Store>(file, { schema: 1, topics: {} }).topics[code] ?? empty(code));
	const userQuote = (quote: string) => {
		if (!quote.trim() || quote.length > 1200 || !options.message.includes(quote)) throw new Error("咨询记录须逐字引用本轮用户原话，不能把模型猜测写成用户事实。");
	};
	return {
		read,
		saveDecision(decision: DecisionSnapshot) {
			const record = read(decision.code);
			if (record.decision) record.history = [record.decision, ...(record.history ?? [])].slice(0, 8);
			record.decision = { ...decision, at };
			record.updatedAt = at;
			record.lastMessageId = messageId;
			drafts.set(decision.code, record);
		},
		update(code: string, patch: ConsultationPatch, evidence: readonly ToolEvidence[]) {
			let record = read(code);
			if (patch.resetQuote !== undefined) { userQuote(patch.resetQuote); record = empty(code); }
			let question = record.pendingQuestion;
			if (patch.replyTo) {
				userQuote(patch.replyTo.quote);
				if (question?.id !== patch.replyTo.id) question = consumedQuestions.get(code);
				if (!question || question.id !== patch.replyTo.id) throw new Error("所回答的问题不是该股票当前待回答的问题，请重新读取咨询记录。");
				consumedQuestions.set(code, question);
			}
			for (const fact of patch.facts ?? []) {
				userQuote(fact.quote);
				if (!fact.key.trim() || fact.key.length > 64 || ["__proto__", "constructor", "prototype"].includes(fact.key)) throw new Error("咨询字段名称无效。");
				record.facts[fact.key] = { quote: fact.quote, messageId, at, ...(patch.replyTo ? { question } : {}) };
			}
			if (Object.keys(record.facts).length > 12) throw new Error("咨询记录只保留关键用户信息，请合并重复字段。");
			if (patch.hypotheses !== undefined) record.hypotheses = patch.hypotheses.map(hypothesis => {
				if (!hypothesis.text.trim() || hypothesis.text.length > 600 || !hypothesis.supports.length || hypothesis.supports.length > 3)
					throw new Error("动机猜测须简短，并附用户原话或本轮工具证据。");
				const supports = hypothesis.supports.map(support => {
					if (support.kind === "user") { userQuote(support.quote); return { kind: "user" as const, quote: support.quote }; }
					const source = evidence.find(entry => entry.tool === support.tool && support.quote.trim() && entry.text.includes(support.quote));
					if (!source) throw new Error("动机猜测引用的工具证据尚未取得，不能据此推断用户动机。");
					return { kind: "tool" as const, tool: source.tool, quote: support.quote, ...(source.marketDate ? { marketDate: source.marketDate } : {}) };
				});
				return { text: hypothesis.text, status: "unconfirmed" as const, supports, at };
			});
			if (record.hypotheses.length > 3) throw new Error("一次只保留最相关的少量动机假设。");
			if (patch.replyTo) { delete record.pendingQuestion; if (patch.hypotheses === undefined) record.hypotheses = []; }
			if (patch.question !== undefined) {
				if (!patch.question.trim() || patch.question.length > 600) throw new Error("待回答问题须简短。");
				record.pendingQuestion = { id: randomUUID(), text: patch.question, at };
				proposedQuestions.add(record.pendingQuestion.id);
			}
			record.updatedAt = at;
			record.lastMessageId = messageId;
			drafts.set(code, record);
			return read(code);
		},
		commit(answer: string, shown?: { code: string; events: Omit<ShownEvent, "firstShown">[] }, partial = false) {
			// A delivered excerpt can establish what the reader has seen. It never publishes draft notes.
			const changes = partial ? new Map<string, ConsultationRecord>() : new Map(drafts);
			if (shown?.events.length && !changes.has(shown.code))
				changes.set(shown.code, loadJson<Store>(file, { schema: 1, topics: {} }).topics[shown.code] ?? empty(shown.code));
			if (!changes.size) return;
			const lock = new Lock("sessions/consultation-records/" + digest);
			lock.acquire();
			try {
				const store = loadJson<Store>(file, { schema: 1, topics: {} });
				for (const [code, draft] of changes) {
					const previous = store.topics[code];
					if (previous?.lastMessageId === messageId) continue;
					const record = structuredClone(partial ? previous ?? empty(code) : draft);
					if (shown?.code === code && shown.events.length) {
						const events = record.shown ?? [];
						for (const event of shown.events) {
							if (!events.some(e => e.source === event.source && e.title === event.title && e.published === event.published))
								events.unshift({ ...event, firstShown: at });
						}
						record.shown = events.slice(0, 64);
						record.updatedAt = at;
						record.lastMessageId = messageId;
					}
					if (record.pendingQuestion && proposedQuestions.has(record.pendingQuestion.id) && !answer.includes(record.pendingQuestion.text)) delete record.pendingQuestion;
					record.revision = (previous?.revision ?? 0) + 1;
					store.topics[code] = record;
				}
				store.topics = Object.fromEntries(Object.entries(store.topics).sort(([, a], [, b]) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).slice(0, 20));
				saveJson(file, store);
			} finally { lock.release(); }
		},
	};
}

export const CONSULTATION_CONTEXT = "当前股票的咨询记录（facts 仅为用户原话或题设，不是已核验行情；动机假设尚未确认；旧行情与旧操作请求不构成本轮证据或授权）：\n";
