import {
	computeDownstreamDependents,
	createSchedule,
	formatInterval,
	preview,
	summarizeFsrsSchedule,
	type RelationStatus,
} from "../core/index.ts";
import { getDiagnosticsReport } from "../engine/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import { computeGraphLayout, computeRadarGeometry } from "./layout.ts";
import { renderDashboardHtml } from "./ui.ts";

export interface ApiResponse {
	status: number;
	contentType: string;
	body: string;
}

function jsonResponse(status: number, payload: unknown): ApiResponse {
	return {
		status,
		contentType: "application/json; charset=utf-8",
		body: JSON.stringify(payload),
	};
}

function htmlResponse(status: number, html: string): ApiResponse {
	return {
		status,
		contentType: "text/html; charset=utf-8",
		body: html,
	};
}

const VALID_RELATION_STATUSES = new Set<RelationStatus>(["approved", "suggested", "rejected"]);

export function handleApiRequest(
	store: TutorStore,
	method: string,
	rawUrl: string,
	bodyText: string = "",
): ApiResponse {
	const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
	const pathname = parsedUrl.pathname;
	const upperMethod = method.toUpperCase();

	if (upperMethod === "GET" && pathname === "/") {
		return htmlResponse(200, renderDashboardHtml());
	}

	if (upperMethod === "GET" && pathname === "/api/overview") {
		const diag = getDiagnosticsReport(store);
		return jsonResponse(200, {
			...diag,
			radar_geometry: computeRadarGeometry(diag.radar),
			documents: store.listDocuments(),
		});
	}

	if (upperMethod === "GET" && pathname === "/api/graph") {
		const docFilter = parsedUrl.searchParams.get("doc") || undefined;
		const domainFilter = parsedUrl.searchParams.get("domain") || undefined;
		const now = new Date();
		const documents = store.listDocuments();
		const topics = store.listTopics({ documentId: docFilter, domainArea: domainFilter });
		const topicIdSet = new Set(topics.map((t) => t.id));
		const allDomains = store.listTopicDomains();
		const domainsByTopic = new Map<string, string[]>();
		for (const td of allDomains) {
			const list = domainsByTopic.get(td.topic_id);
			if (list) list.push(td.domain_area);
			else domainsByTopic.set(td.topic_id, [td.domain_area]);
		}

		const masteryByTopic = store.getAllMastery(now);
		const scheduleByTopic = store.getAllSchedules();
		const allRelations = store.listRelations();
		const approvedPrereqs = allRelations.filter(
			(r) => r.relation_type === "prerequisite_of" && r.status === "approved",
		);
		const downstreamMap = computeDownstreamDependents(approvedPrereqs);

		const nodes = topics.map((topic) => {
			const mastery = masteryByTopic.get(topic.id)!;
			const sched = scheduleByTopic.get(topic.id);
			const fsrs = sched ? summarizeFsrsSchedule(sched, now) : null;
			const downstreamCount = downstreamMap.get(topic.id)?.size ?? 0;
			return {
				...topic,
				domains: domainsByTopic.get(topic.id) ?? [],
				mastery,
				fsrs,
				downstream_count: downstreamCount,
				is_bottleneck: downstreamCount > 0 && mastery.overall_score < 0.65,
			};
		});

		const edges = allRelations.filter(
			(r) => topicIdSet.has(r.source_topic_id) && topicIdSet.has(r.target_topic_id),
		);
		const positions = computeGraphLayout(nodes, edges);
		const positionedNodes = nodes.map((node) => {
			const pos = positions.get(node.id) ?? { x: 0, y: 0 };
			return { ...node, x: pos.x, y: pos.y };
		});

		return jsonResponse(200, { documents, nodes: positionedNodes, edges });
	}

	if (upperMethod === "GET" && pathname.startsWith("/api/topics/")) {
		const topicId = decodeURIComponent(pathname.slice("/api/topics/".length));
		if (!topicId || topicId.includes("/")) {
			return jsonResponse(404, { error: "Not found" });
		}
		const topic = store.getTopic(topicId);
		if (!topic) {
			return jsonResponse(404, { error: `Topic not found: ${topicId}` });
		}
		const now = new Date();
		const nowMs = now.getTime();
		const sched = store.getAllSchedules().get(topicId);
		const baseSched = sched ?? createSchedule(nowMs);
		const prev = preview(baseSched, nowMs);
		const allTopicsById = new Map(store.listTopics().map((t) => [t.id, t.title]));
		const relations = store.listRelations({ topicId }).map((r) => ({
			...r,
			source_title: allTopicsById.get(r.source_topic_id) ?? r.source_topic_id,
			target_title: allTopicsById.get(r.target_topic_id) ?? r.target_topic_id,
		}));

		return jsonResponse(200, {
			topic,
			domains: store.listTopicDomains(topicId),
			chunks: store.getChunksForTopic(topicId),
			relations,
			mastery: store.getAllMastery(now).get(topicId) ?? null,
			fsrs: sched ? summarizeFsrsSchedule(sched, now) : null,
			fsrs_previews: {
				1: formatInterval(prev[1], nowMs),
				2: formatInterval(prev[2], nowMs),
				3: formatInterval(prev[3], nowMs),
				4: formatInterval(prev[4], nowMs),
			},
			recent_attempts: store.listAttempts({ topicId }).slice(-15).reverse(),
		});
	}

	if (upperMethod === "GET" && pathname === "/api/roadmap") {
		const domainFilter = parsedUrl.searchParams.get("domain") || undefined;
		const dueParam = parsedUrl.searchParams.get("due");
		const onlyDue = dueParam === "1" || dueParam === "true";
		const limitParam = Number(parsedUrl.searchParams.get("limit") || "10");
		const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(50, limitParam) : 10;
		const diag = getDiagnosticsReport(store, { domainFilter, onlyDue, roadmapLimit: limit });
		return jsonResponse(200, {
			recommendations: diag.recommendations,
			bottlenecks: diag.bottlenecks,
			due_count: diag.due_count,
		});
	}

	const relationMatch = pathname.match(/^\/api\/relations\/([^/]+)\/status$/);
	if (relationMatch) {
		if (upperMethod !== "POST") {
			return jsonResponse(405, { error: "Method not allowed" });
		}
		const relId = decodeURIComponent(relationMatch[1]!);
		let payload: { status?: string };
		try {
			payload = (bodyText ? JSON.parse(bodyText) : {}) as { status?: string };
		} catch {
			return jsonResponse(400, { error: "Invalid JSON body" });
		}
		const status = payload.status as RelationStatus | undefined;
		if (!status || !VALID_RELATION_STATUSES.has(status)) {
			return jsonResponse(400, {
				error: "status must be one of: approved, suggested, rejected",
			});
		}
		try {
			const updated = store.updateRelationStatus(relId, status);
			return jsonResponse(200, updated);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes("Relation not found")) {
				return jsonResponse(404, { error: msg });
			}
			if (msg.includes("creates a cycle")) {
				return jsonResponse(409, { error: msg });
			}
			return jsonResponse(400, { error: msg });
		}
	}

	return jsonResponse(404, { error: "Not found" });
}
