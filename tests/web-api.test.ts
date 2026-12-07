import assert from "node:assert/strict";
import test from "node:test";
import { TutorStore } from "../src/store/sqlite.ts";
import { createWebServer, handleApiRequest } from "../src/web/index.ts";

function seedStore(): {
	store: TutorStore;
	docId: string;
	tRootId: string;
	tChildId: string;
	tExtraId: string;
	suggestedRelId: string;
	cyclicSuggestedRelId: string;
} {
	const store = new TutorStore(":memory:");
	const doc = store.upsertDocumentBundle({
		schema_version: 1,
		document: {
			id: "doc_ostep",
			title: "OSTEP Virtualization",
			file_path: "/tmp/ostep.pdf",
			checksum: "abc123",
			domain_area: "operating_systems",
			total_pages: 10,
			extracted_at: "2026-12-01T10:00:00Z",
			warnings: [],
		},
		toc: [{ level: 1, title: "Limited Direct Execution", page: 1 }],
		chunks: [
			{
				id: "doc_ostep_c0000",
				chunk_index: 0,
				section_ref: "Limited Direct Execution",
				heading_path: ["Limited Direct Execution"],
				page_start: 1,
				page_end: 3,
				content: "User mode vs kernel mode trap table mechanics.",
				char_count: 46,
				token_estimate: 12,
			},
		],
	});

	const tRoot = store.upsertTopic({
		id: "top_lde",
		title: "Limited Direct Execution",
		summary: "Safe CPU virtualization via hardware traps.",
		document_id: doc.id,
		section_ref: "Limited Direct Execution",
	});
	const tChild = store.upsertTopic({
		id: "top_sched",
		title: "CPU Scheduling",
		summary: "Choosing which ready process runs next.",
		document_id: doc.id,
		section_ref: "CPU Scheduling",
	});
	const tExtra = store.upsertTopic({
		id: "top_tlb",
		title: "TLB",
		summary: "Translation Lookaside Buffer hardware cache.",
		document_id: doc.id,
		section_ref: "Paging",
	});

	for (const t of [tRoot, tChild]) {
		store.addTopicDomain(t.id, "operating_systems", 1.0);
	}
	store.addTopicDomain(tExtra.id, "computer_architecture", 1.0);
	store.linkTopicChunk(tRoot.id, "doc_ostep_c0000", 1.0);

	// tRoot is prerequisite of tChild (making tRoot a bottleneck until mastered)
	store.addRelation({
		source_topic_id: tRoot.id,
		target_topic_id: tChild.id,
		relation_type: "prerequisite_of",
		status: "approved",
		evidence_chunk_id: "doc_ostep_c0000",
	});

	// Overdue FSRS attempt on tRoot (10 days ago)
	store.recordAttempt({
		topic_id: tRoot.id,
		mode_id: "self_explanation",
		timestamp: new Date(Date.now() - 10 * 86_400_000).toISOString(),
		duration_ms: 15_000,
		self_rating: 4,
		ai_outcome: "partial",
		ai_score: 0.5,
		ai_feedback: "Missed trap table boot setup.",
	});

	const suggested = store.addRelation({
		source_topic_id: tRoot.id,
		target_topic_id: tExtra.id,
		relation_type: "related_to",
		status: "suggested",
		rationale: "Both touch hardware privilege/MMU state.",
	});

	// A suggested prerequisite_of that would create a cycle if approved
	// First add tChild -> tExtra approved, then suggest tExtra -> tRoot? No: add tRoot -> tChild approved, then add tChild -> tRoot as rejected?
	// Instead: add tChild -> tExtra (approved), and add tChild -> tRoot? No: wouldCreatePrerequisiteCycle checks non-rejected prerequisite_of on insert too.
	// Wait: we can insert a suggested relation tChild -> tRoot only if not rejected, so let's insert tChild -> tRoot via SQL or test cycle via adding tExtra -> tChild approved then tChild -> tExtra.
	// Actually, store.addRelation rejects cycles even for status='suggested'. Let's verify how a conflict happens:
	// Suppose r1 (tChild -> tExtra, suggested) and r2 (tExtra -> tChild, suggested) cannot both be non-rejected;
	// If r1 was inserted as 'rejected' and someone tries to approve it while tExtra -> tChild is 'approved', updateRelationStatus throws Cycle!
	store.addRelation({
		source_topic_id: tExtra.id,
		target_topic_id: tChild.id,
		relation_type: "prerequisite_of",
		status: "approved",
	});
	const cyclicRejected = store.addRelation({
		source_topic_id: tChild.id,
		target_topic_id: tExtra.id,
		relation_type: "prerequisite_of",
		status: "rejected",
	});

	return {
		store,
		docId: doc.id,
		tRootId: tRoot.id,
		tChildId: tChild.id,
		tExtraId: tExtra.id,
		suggestedRelId: suggested.id,
		cyclicSuggestedRelId: cyclicRejected.id,
	};
}

test("handleApiRequest serves overview, graph, topic details, roadmap, and relation mutations", () => {
	const { store, docId, tRootId, suggestedRelId, cyclicSuggestedRelId } = seedStore();
	try {
		const home = handleApiRequest(store, "GET", "/");
		assert.equal(home.status, 200);
		assert.match(home.contentType, /text\/html/);

		const overviewRes = handleApiRequest(store, "GET", "/api/overview");
		assert.equal(overviewRes.status, 200);
		const overview = JSON.parse(overviewRes.body) as {
			radar: unknown[];
			due_count: number;
			due_reviews: unknown[];
			bottlenecks: unknown[];
			mode_stats: unknown[];
			overconfident_topics: unknown[];
			total_topics: number;
			total_attempts: number;
			documents: unknown[];
		};
		assert.ok(overview.radar.length >= 6);
		assert.equal(overview.due_count, 1);
		assert.equal(overview.bottlenecks.length, 2);
		assert.equal(overview.overconfident_topics.length, 1);
		assert.equal(overview.total_topics, 3);
		assert.equal(overview.total_attempts, 1);
		assert.equal(overview.documents.length, 1);

		const graphRes = handleApiRequest(store, "GET", `/api/graph?doc=${docId}`);
		assert.equal(graphRes.status, 200);
		const graph = JSON.parse(graphRes.body) as {
			documents: unknown[];
			nodes: Array<{ id: string; is_bottleneck: boolean; downstream_count: number; mastery: unknown; fsrs: unknown; domains: string[] }>;
			edges: unknown[];
		};
		assert.equal(graph.nodes.length, 3);
		const ldeNode = graph.nodes.find((n) => n.id === tRootId)!;
		assert.equal(ldeNode.is_bottleneck, true);
		assert.equal(ldeNode.downstream_count, 1);
		assert.ok(ldeNode.domains.includes("operating_systems"));

		const domainGraphRes = handleApiRequest(store, "GET", "/api/graph?domain=computer_architecture");
		assert.equal(domainGraphRes.status, 200);
		const domainGraph = JSON.parse(domainGraphRes.body) as { nodes: Array<{ id: string }> };
		assert.equal(domainGraph.nodes.length, 1);
		assert.equal(domainGraph.nodes[0]!.id, "top_tlb");

		const topicRes = handleApiRequest(store, "GET", `/api/topics/${tRootId}`);
		assert.equal(topicRes.status, 200);
		const topicDetail = JSON.parse(topicRes.body) as {
			topic: { id: string };
			chunks: unknown[];
			fsrs_previews: Record<string, string>;
			recent_attempts: unknown[];
		};
		assert.equal(topicDetail.topic.id, tRootId);
		assert.equal(topicDetail.chunks.length, 1);
		assert.ok(typeof topicDetail.fsrs_previews["3"] === "string");
		assert.equal(topicDetail.recent_attempts.length, 1);

		assert.equal(handleApiRequest(store, "GET", "/api/topics/missing").status, 404);

		const roadmapRes = handleApiRequest(store, "GET", "/api/roadmap?due=1&limit=5");
		assert.equal(roadmapRes.status, 200);
		const roadmap = JSON.parse(roadmapRes.body) as { recommendations: Array<{ topic: { id: string }; document_title?: string | null }>; due_count: number };
		assert.equal(roadmap.due_count, 1);
		assert.equal(roadmap.recommendations[0]!.topic.id, tRootId);
		assert.equal(roadmap.recommendations[0]!.document_title, "OSTEP Virtualization");

		const docRoadmapRes = handleApiRequest(store, "GET", `/api/roadmap?doc=${docId}&limit=5`);
		assert.equal(docRoadmapRes.status, 200);
		const docRoadmap = JSON.parse(docRoadmapRes.body) as { recommendations: Array<{ topic: { document_id: string | null } }> };
		assert.ok(docRoadmap.recommendations.length >= 1);
		assert.ok(docRoadmap.recommendations.every((r) => r.topic.document_id === docId));

		// Relation status mutations
		const badStatus = handleApiRequest(
			store,
			"POST",
			`/api/relations/${suggestedRelId}/status`,
			JSON.stringify({ status: "bogus" }),
		);
		assert.equal(badStatus.status, 400);

		const approveOk = handleApiRequest(
			store,
			"POST",
			`/api/relations/${suggestedRelId}/status`,
			JSON.stringify({ status: "approved" }),
		);
		assert.equal(approveOk.status, 200);
		assert.equal((JSON.parse(approveOk.body) as { status: string }).status, "approved");

		const cycleConflict = handleApiRequest(
			store,
			"POST",
			`/api/relations/${cyclicSuggestedRelId}/status`,
			JSON.stringify({ status: "approved" }),
		);
		assert.equal(cycleConflict.status, 409);

		assert.equal(
			handleApiRequest(store, "POST", "/api/relations/rel_missing/status", JSON.stringify({ status: "approved" }))
				.status,
			404,
		);
		assert.equal(handleApiRequest(store, "GET", "/api/nope").status, 404);
	} finally {
		store.close();
	}
});

test("createWebServer listens on loopback and serves live HTTP API requests", async () => {
	const { store, suggestedRelId } = seedStore();
	const server = createWebServer(store);
	try {
		const info = await server.start(0, "127.0.0.1");
		const overviewResp = await fetch(`${info.url}/api/overview`);
		assert.equal(overviewResp.status, 200);
		const overviewJson = (await overviewResp.json()) as { total_topics: number };
		assert.equal(overviewJson.total_topics, 3);

		const postResp = await fetch(`${info.url}/api/relations/${suggestedRelId}/status`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ status: "rejected" }),
		});
		assert.equal(postResp.status, 200);
		const postJson = (await postResp.json()) as { status: string };
		assert.equal(postJson.status, "rejected");
	} finally {
		await server.stop();
		store.close();
	}
});
