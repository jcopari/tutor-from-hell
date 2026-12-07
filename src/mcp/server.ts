#!/usr/bin/env node
import { createInterface } from "node:readline";
import { stdin, stdout, stderr } from "node:process";
import {
	computeTopicMastery,
	countStudyNeighbors,
	createSchedule,
	formatInterval,
	preview,
	recommendStudyMode,
	summarizeFsrsSchedule,
	type AiOutcome,
	type RelationStatus,
	type SelfRating,
	type StudyModeId,
} from "../core/index.ts";
import {
	buildProbePlan,
	commitStudyAttempt,
	extractUnresolvedGaps,
	getDiagnosticsReport,
	listEnrichedRelations,
} from "../engine/index.ts";
import { defaultDbPath, TutorStore } from "../store/sqlite.ts";

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
	{
		name: "tfh_get_radar",
		description: "Get the user's career Skill Radar comparing current topic mastery against domain targets.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
	{
		name: "tfh_get_roadmap",
		description: "Get the next recommended study topics ordered by prerequisites, bottlenecks, and career gaps.",
		inputSchema: {
			type: "object",
			properties: {
				domain_area: { type: "string", description: "Optional domain filter (e.g. operating_systems)" },
				document_id: { type: "string", description: "Optional document ID filter" },
				limit: { type: "number", description: "Maximum number of recommendations (default 5)" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "tfh_list_topics",
		description: "List topics stored in the knowledge graph with optional domain or document filters.",
		inputSchema: {
			type: "object",
			properties: {
				domain_area: { type: "string" },
				document_id: { type: "string" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "tfh_get_topic_context",
		description: "Fetch a topic's summary, linked textbook chunks, approved neighbors, mastery scores, and recent attempts.",
		inputSchema: {
			type: "object",
			properties: {
				topic_id: { type: "string", description: "Topic ID to inspect" },
			},
			required: ["topic_id"],
			additionalProperties: false,
		},
	},
	{
		name: "tfh_record_attempt",
		description: "Log a completed study or coding-practice attempt (from Antigravity/Cursor) into the append-only SQLite ledger.",
		inputSchema: {
			type: "object",
			properties: {
				topic_id: { type: "string" },
				mode_id: {
					type: "string",
					enum: ["active_recall", "self_explanation", "interleaving", "practical_transfer"],
				},
				duration_ms: { type: "number" },
				confidence_pre: { type: "number", enum: [1, 2, 3, 4] },
				self_rating: { type: "number", enum: [1, 2, 3, 4] },
				ai_outcome: { type: "string", enum: ["success", "partial", "fail"] },
				ai_score: { type: "number", minimum: 0, maximum: 1 },
				ai_feedback: { type: "string" },
				missing_concepts: { type: "array", items: { type: "string" } },
				prompt_text: { type: "string" },
				user_response: { type: "string" },
				notes: { type: "string" },
			},
			required: ["topic_id", "mode_id", "duration_ms", "self_rating"],
			additionalProperties: false,
		},
	},
	{
		name: "tfh_get_stats",
		description: "Get full study diagnostics: mode stats, prerequisite bottlenecks, overconfidence alerts, and radar.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
	{
		name: "tfh_get_due_reviews",
		description: "List topics whose FSRS-6 spaced-repetition review is due now, with interval previews for ratings 1-4.",
		inputSchema: {
			type: "object",
			properties: {
				domain_area: { type: "string", description: "Optional domain filter" },
				limit: { type: "number", description: "Maximum number of due reviews (default 10)" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "tfh_list_pending_links",
		description: "List pending suggested knowledge graph links (including cross-book OSTEP <-> CSAPP links) awaiting approval.",
		inputSchema: {
			type: "object",
			properties: {
				doc_id: { type: "string", description: "Optional document ID filter" },
				cross_book_only: { type: "boolean", description: "Only return links connecting two different books" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "tfh_review_link",
		description: "Approve or reject a suggested topic relation in the knowledge graph.",
		inputSchema: {
			type: "object",
			properties: {
				relation_id: { type: "string", description: "Relation ID to review" },
				status: { type: "string", enum: ["approved", "rejected"] },
			},
			required: ["relation_id", "status"],
			additionalProperties: false,
		},
	},
	{
		name: "tfh_get_probe_plan",
		description: "Build a foundational-first diagnostic probe plan over approved prerequisite ancestors of a target topic.",
		inputSchema: {
			type: "object",
			properties: {
				topic_id: { type: "string", description: "Target topic ID to measure readiness for" },
				include_consolidated: { type: "boolean", description: "Include already-consolidated prerequisites" },
				max_steps: { type: "number", description: "Maximum number of probe steps (default 5)" },
			},
			required: ["topic_id"],
			additionalProperties: false,
		},
	},
] as const;

function writeResponse(payload: Record<string, unknown>): void {
	stdout.write(JSON.stringify(payload) + "\n");
}

function sendResult(id: string | number | null, result: unknown): void {
	writeResponse({ jsonrpc: "2.0", id, result });
}

function sendError(id: string | number | null, code: number, message: string): void {
	writeResponse({ jsonrpc: "2.0", id, error: { code, message } });
}

function handleToolCall(store: TutorStore, name: string, args: Record<string, unknown>): unknown {
	switch (name) {
		case "tfh_get_radar": {
			const diag = getDiagnosticsReport(store);
			return { radar: diag.radar, total_topics: diag.total_topics, total_attempts: diag.total_attempts };
		}
		case "tfh_get_roadmap": {
			const domainFilter = typeof args.domain_area === "string" ? args.domain_area : undefined;
			const documentFilter = typeof args.document_id === "string" ? args.document_id : undefined;
			const limit = typeof args.limit === "number" ? args.limit : 5;
			const diag = getDiagnosticsReport(store, {
				domainFilter,
				documentFilter,
				roadmapLimit: limit,
			});
			return { recommendations: diag.recommendations, bottlenecks: diag.bottlenecks };
		}
		case "tfh_list_topics": {
			const topics = store.listTopics({
				domainArea: typeof args.domain_area === "string" ? args.domain_area : undefined,
				documentId: typeof args.document_id === "string" ? args.document_id : undefined,
			});
			const mastery = store.getAllMastery();
			return topics.map((t) => ({ ...t, mastery: mastery.get(t.id) ?? null }));
		}
		case "tfh_get_topic_context": {
			const topicId = String(args.topic_id || "");
			const topic = store.getTopic(topicId);
			if (!topic) {
				throw new Error(`Topic not found: ${topicId}`);
			}
			const topicAttempts = store.listAttempts({ topicId });
			const topicRelations = store.listRelations({ topicId });
			const sched = store.getAllSchedules().get(topicId);
			const fsrs = sched ? summarizeFsrsSchedule(sched) : null;
			const mastery = store.getAllMastery().get(topicId) ?? computeTopicMastery(topicId, topicAttempts);
			const neighborCount = countStudyNeighbors(topicRelations).get(topicId) ?? 0;
			const modeRec = recommendStudyMode({
				mastery,
				attempts: topicAttempts,
				neighborCount,
				fsrs,
			});
			return {
				topic,
				domains: store.listTopicDomains(topicId),
				chunks: store.getChunksForTopic(topicId),
				relations: topicRelations,
				mastery,
				fsrs,
				recommended_mode: modeRec.mode_id,
				recommended_mode_reason: modeRec.reason,
				unresolved_gaps: extractUnresolvedGaps(topicAttempts),
				recent_attempts: topicAttempts.slice(-10),
			};
		}
		case "tfh_record_attempt": {
			const missingConcepts = Array.isArray(args.missing_concepts)
				? args.missing_concepts.filter((x): x is string => typeof x === "string")
				: undefined;
			const res = commitStudyAttempt(store, {
				topic_id: String(args.topic_id),
				mode_id: String(args.mode_id) as StudyModeId,
				duration_ms: Number(args.duration_ms),
				confidence_pre:
					args.confidence_pre === 1 ||
					args.confidence_pre === 2 ||
					args.confidence_pre === 3 ||
					args.confidence_pre === 4
						? (args.confidence_pre as SelfRating)
						: null,
				self_rating: Number(args.self_rating) as SelfRating,
				ai_outcome: typeof args.ai_outcome === "string" ? (args.ai_outcome as AiOutcome) : null,
				ai_score: typeof args.ai_score === "number" ? args.ai_score : null,
				ai_feedback: typeof args.ai_feedback === "string" ? args.ai_feedback : null,
				missing_concepts: missingConcepts,
				prompt_text: typeof args.prompt_text === "string" ? args.prompt_text : null,
				user_response: typeof args.user_response === "string" ? args.user_response : null,
				notes: typeof args.notes === "string" ? args.notes : null,
			});
			return res;
		}
		case "tfh_get_stats": {
			return getDiagnosticsReport(store);
		}
		case "tfh_get_due_reviews": {
			const domainFilter = typeof args.domain_area === "string" ? args.domain_area : undefined;
			const limit = typeof args.limit === "number" ? args.limit : 10;
			const now = new Date();
			const nowMs = now.getTime();
			const diag = getDiagnosticsReport(store, { domainFilter, now });
			const schedules = store.getAllSchedules();
			const dueReviews = diag.due_reviews.slice(0, limit).map((entry) => {
				const sched = schedules.get(entry.topic_id) ?? createSchedule(nowMs);
				const prev = preview(sched, nowMs);
				return {
					...entry,
					previews: {
						1: formatInterval(prev[1], nowMs),
						2: formatInterval(prev[2], nowMs),
						3: formatInterval(prev[3], nowMs),
						4: formatInterval(prev[4], nowMs),
					},
				};
			});
			return {
				due_count: diag.due_count,
				due_reviews: dueReviews,
			};
		}
		case "tfh_list_pending_links": {
			const docId = typeof args.doc_id === "string" ? args.doc_id : undefined;
			const crossBookOnly = Boolean(args.cross_book_only);
			return listEnrichedRelations(store, {
				status: "suggested",
				docId,
				crossBookOnly,
			});
		}
		case "tfh_review_link": {
			const relationId = String(args.relation_id || "");
			const status = String(args.status || "") as RelationStatus;
			if (status !== "approved" && status !== "rejected") {
				throw new Error("status must be 'approved' or 'rejected'");
			}
			return store.updateRelationStatus(relationId, status);
		}
		case "tfh_get_probe_plan": {
			const topicId = String(args.topic_id || "");
			return buildProbePlan(store, topicId, {
				includeConsolidated: Boolean(args.include_consolidated),
				maxSteps: typeof args.max_steps === "number" ? args.max_steps : undefined,
			});
		}
		default:
			throw new Error(`Unknown tool: ${name}`);
	}
}

function main(): void {
	const store = new TutorStore(defaultDbPath());
	const rl = createInterface({ input: stdin, crlfDelay: Infinity });

	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;

		let req: JsonRpcRequest;
		try {
			req = JSON.parse(trimmed) as JsonRpcRequest;
		} catch (err) {
			sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}

		// Notifications have no id and expect no response.
		const hasId = req.id !== undefined;
		const reqId = req.id ?? null;

		if (req.method === "notifications/initialized" || req.method.startsWith("notifications/")) {
			return;
		}

		if (req.method === "initialize") {
			const clientVersion =
				typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "2024-11-05";
			sendResult(reqId, {
				protocolVersion: clientVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "tutor-from-hell", version: "0.1.0" },
			});
			return;
		}

		if (req.method === "ping") {
			if (hasId) sendResult(reqId, {});
			return;
		}

		if (req.method === "tools/list") {
			sendResult(reqId, { tools: TOOL_DEFINITIONS });
			return;
		}

		if (req.method === "tools/call") {
			const params = req.params ?? {};
			const toolName = typeof params.name === "string" ? params.name : "";
			const toolArgs =
				typeof params.arguments === "object" && params.arguments !== null
					? (params.arguments as Record<string, unknown>)
					: {};
			try {
				const output = handleToolCall(store, toolName, toolArgs);
				sendResult(reqId, {
					content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
				});
			} catch (err) {
				sendResult(reqId, {
					isError: true,
					content: [
						{
							type: "text",
							text: err instanceof Error ? err.message : String(err),
						},
					],
				});
			}
			return;
		}

		if (hasId) {
			sendError(reqId, -32601, `Method not found: ${req.method}`);
		}
	});

	rl.on("close", () => {
		store.close();
	});

	stderr.write(`tutor-from-hell MCP stdio server ready (db=${defaultDbPath()})\n`);
}

main();
