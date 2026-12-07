import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
	commitStudyAttempt,
	evaluateStudyAnswer,
	extractUnresolvedGaps,
	generateStudyChallenge,
	getDiagnosticsReport,
	getGraphView,
	ingestBundleIntoStore,
	resolveExtractorDir,
	runPythonExtractor,
	selectRelevantChunks,
	suggestCrossBookLinks,
	suggestCrossBookLinksDeterministic,
} from "../src/engine/index.ts";
import { FakeLlmProvider } from "../src/llm/index.ts";
import { TutorStore } from "../src/store/sqlite.ts";

const execFileAsync = promisify(execFile);

async function createSampleOstepPdf(pdfPath: string): Promise<void> {
	const pyScript = `
import pymupdf
doc = pymupdf.open()
pages = [
    ("Limited Direct Execution", "The OS uses Limited Direct Execution (LDE). User mode restricts privileged instructions; trap instructions transfer control via the trap table into kernel mode."),
    ("CPU Scheduling", "Scheduling algorithms such as FIFO, SJF, and MLFQ decide which ready process runs next on the CPU."),
    ("Paging and TLB", "Paging maps virtual pages to physical frames. The TLB caches translations to speed up virtual address translation."),
]
for title, body in pages:
    page = doc.new_page()
    page.insert_text((72, 72), title, fontsize=18)
    page.insert_text((72, 110), body, fontsize=11)
doc.set_toc([[1, "Limited Direct Execution", 1], [1, "CPU Scheduling", 2], [1, "Paging and TLB", 3]])
doc.save(${JSON.stringify(pdfPath)})
doc.close()
`;
	await execFileAsync(process.env.UV_BIN || "uv", [
		"run",
		"--project",
		resolveExtractorDir(),
		"python",
		"-c",
		pyScript,
	]);
}

test("End-to-end: Python PDF extract -> 2-pass LLM ingest -> roadmap -> study + rubric -> diagnostics", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-e2e-"));
	const pdfPath = path.join(tmpDir, "ostep-virt.pdf");

	try {
		await createSampleOstepPdf(pdfPath);
		const bundle = await runPythonExtractor(pdfPath, {
			domainArea: "operating_systems",
			title: "OSTEP Virtualization",
			maxChars: 2000,
		});
		assert.equal(bundle.chunks.length, 3);

		const fakeLlm = new FakeLlmProvider({
			handler: (messages) => {
				const userText = messages.map((m) => m.content).join("\n");
				const chunkSection = userText.split("SOURCE CHUNK TEXT:")[1] ?? "";
				if (chunkSection.includes("Limited Direct Execution")) {
					return JSON.stringify({
						topics: [
							{
								title: "Trap Table",
								canonical_key: "trap-table",
								summary: "Kernel-configured table mapping trap numbers to safe handler addresses.",
								domains: ["operating_systems", "computer_architecture"],
							},
						],
						relations: [
							{
								source_key: "trap-table",
								target_key: "limited-direct-execution",
								relation_type: "prerequisite_of",
								confidence: 0.95,
								rationale: "LDE relies on the trap table for safe user-to-kernel transitions.",
							},
						],
					});
				}
				if (chunkSection.includes("CPU Scheduling")) {
					return JSON.stringify({
						topics: [
							{
								title: "MLFQ",
								canonical_key: "mlfq",
								summary: "Multi-Level Feedback Queue adjusts job priority dynamically.",
							},
						],
						relations: [
							{
								source_key: "limited-direct-execution",
								target_key: "mlfq",
								relation_type: "prerequisite_of",
								confidence: 0.9,
							},
						],
					});
				}
				if (chunkSection.includes("Paging and TLB")) {
					return JSON.stringify({
						topics: [
							{
								title: "TLB",
								canonical_key: "tlb",
								summary: "Hardware cache for recent virtual-to-physical page translations.",
								domains: ["computer_architecture"],
							},
						],
						relations: [],
					});
				}
				if (userText.includes("Target Topic:")) {
					return JSON.stringify({
						prompt: "Why must the kernel initialize the trap table at boot time rather than letting user programs supply jump targets?",
						expected_points: [
							"Prevent arbitrary kernel code execution",
							"User programs cannot control privileged jump addresses",
						],
					});
				}
				if (userText.includes("Learner's Answer:")) {
					return JSON.stringify({
						ai_outcome: "partial",
						ai_score: 0.45,
						missing_concepts: ["Privilege escalation prevention"],
						feedback: "You mentioned traps, but missed why user-supplied addresses break hardware isolation.",
						reference_answer: "The kernel sets the trap table in privileged mode at boot so user apps can only enter vetted handlers.",
					});
				}
				if (userText.includes("Book A")) {
					return JSON.stringify({ links: [] });
				}
				return "{}";
			},
		});

		const store = new TutorStore(":memory:");
		try {
			const report = await ingestBundleIntoStore(store, bundle, fakeLlm);
			assert.equal(report.chunks_count, 3);
			assert.equal(report.topics_created, 3);
			assert.ok(report.relations_created >= 5);

			const trapTopic = store.findTopicByCanonicalKey(bundle.document.id, "trap-table")!;
			assert.ok(trapTopic);

			// Roadmap should prioritize trap-table because it unlocks LDE -> MLFQ
			const diagBefore = getDiagnosticsReport(store);
			assert.equal(diagBefore.recommendations[0]!.topic.id, trapTopic.id);
			assert.equal(diagBefore.bottlenecks[0]!.topic_id, trapTopic.id);

			// Study session with overconfident self-rating (4=Easy) vs strict AI score (0.45)
			const challenge = await generateStudyChallenge(store, fakeLlm, trapTopic.id, "self_explanation");
			assert.match(challenge.prompt, /trap table/i);
			assert.equal(challenge.context_refs[0]!.page_start, 1);

			const evaluation = await evaluateStudyAnswer(
				store,
				fakeLlm,
				challenge,
				"Because traps go to the OS.",
			);
			assert.equal(evaluation.ai_outcome, "partial");
			assert.equal(evaluation.ai_score, 0.45);

			const { mastery } = commitStudyAttempt(store, {
				topic_id: trapTopic.id,
				mode_id: "self_explanation",
				duration_ms: 12_000,
				self_rating: 4,
				ai_outcome: evaluation.ai_outcome,
				ai_score: evaluation.ai_score,
				ai_feedback: evaluation.feedback,
				prompt_text: challenge.prompt,
				user_response: "Because traps go to the OS.",
				notes: "Forgot privilege boundary",
			});

			assert.ok((mastery.calibration_gap ?? 0) > 0.4);

			const diagAfter = getDiagnosticsReport(store);
			assert.equal(diagAfter.total_attempts, 1);
			assert.equal(diagAfter.overconfident_topics.length, 1);
			assert.equal(diagAfter.overconfident_topics[0]!.topic_id, trapTopic.id);

			// Cross-book link suggestion test against a second minimal doc
			await ingestBundleIntoStore(store, {
				...bundle,
				document: { ...bundle.document, id: "doc_csapp", title: "CSAPP", domain_area: "computer_architecture" },
				chunks: [],
			});
			const linkRes = await suggestCrossBookLinks(store, fakeLlm, bundle.document.id, "doc_csapp");
			assert.equal(linkRes.suggested_count, 0);
		} finally {
			store.close();
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("Engine edge cases: cycle rejection, canonical merge, cross-book suggestions, interleaving, and slow_topics", async () => {
	const store = new TutorStore(":memory:");
	try {
		const docA = {
			schema_version: 1,
			document: {
				id: "doc_a",
				title: "Book A",
				file_path: "/tmp/a.md",
				checksum: "aaa",
				domain_area: "operating_systems",
				total_pages: 2,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{
					id: "doc_a_c0000",
					chunk_index: 0,
					section_ref: "Sec 1",
					heading_path: ["Sec 1"],
					page_start: 1,
					page_end: 1,
					content: "Chunk one discusses Virtual Memory and Page Tables.",
					char_count: 51,
					token_estimate: 13,
				},
				{
					id: "doc_a_c0001",
					chunk_index: 1,
					section_ref: "Sec 2",
					heading_path: ["Sec 2"],
					page_start: 2,
					page_end: 2,
					content: "Chunk two revisits Virtual Memory and proposes a cyclic prereq.",
					char_count: 63,
					token_estimate: 16,
				},
			],
		};

		let chunkCall = 0;
		const llm = new FakeLlmProvider({
			handler: (messages) => {
				const joined = messages.map((m) => m.content).join("\n");
				if (joined.includes("SOURCE CHUNK TEXT")) {
					chunkCall++;
					if (chunkCall === 1) {
						return JSON.stringify({
							topics: [
								{ title: "Virtual Memory", canonical_key: "virtual-memory", summary: "Address space abstraction" },
								{ title: "Page Tables", canonical_key: "page-tables", summary: "Per-process VPN->PFN map" },
							],
							relations: [
								{ source_key: "virtual-memory", target_key: "page-tables", relation_type: "prerequisite_of" },
							],
						});
					}
					return JSON.stringify({
						topics: [
							// Duplicate canonical key merges into existing Virtual Memory topic
							{ title: "Virtual Memory", canonical_key: "virtual-memory", summary: "Updated longer summary for virtual memory." },
						],
						relations: [
							// Cyclic prerequisite_of (page-tables -> virtual-memory) must be rejected
							{ source_key: "page-tables", target_key: "virtual-memory", relation_type: "prerequisite_of" },
						],
					});
				}
				if (joined.includes("Book A (")) {
					const vm = store.findTopicByCanonicalKey("doc_a", "virtual-memory")!;
					const pt = store.findTopicByCanonicalKey("doc_a", "page-tables")!;
					const tlb = store.findTopicByCanonicalKey("doc_b", "tlb-cache")!;
					return JSON.stringify({
						links: [
							{
								source_topic_id: vm.id,
								target_topic_id: tlb.id,
								relation_type: "related_to",
								confidence: 0.9,
								rationale: "TLB accelerates virtual memory translation",
							},
							// Cross-book cycle (tlb -> vm when vm -> pt -> tlb exists) must be rejected
							{
								source_topic_id: tlb.id,
								target_topic_id: vm.id,
								relation_type: "prerequisite_of",
								confidence: 0.8,
							},
							// Intra-book pair (pt -> vm within doc_a) must be skipped
							{
								source_topic_id: pt.id,
								target_topic_id: vm.id,
								relation_type: "related_to",
								confidence: 0.7,
							},
						],
					});
				}
				if (joined.includes("Target Topic:")) {
					if (joined.includes("EMPTY_PROMPT_TRIGGER")) {
						return JSON.stringify({ prompt: "   " });
					}
					return JSON.stringify({
						prompt: "Compare Virtual Memory with Page Tables and TLB Cache.",
						expected_points: ["Address translation", "Hardware caching"],
					});
				}
				return "{}";
			},
		});

		const reportA = await ingestBundleIntoStore(store, docA, llm);
		assert.equal(reportA.topics_created, 2);
		assert.equal(reportA.topics_merged, 1);
		assert.equal(reportA.cycles_rejected, 1);

		const docB = {
			schema_version: 1,
			document: {
				id: "doc_b",
				title: "Book B",
				file_path: "/tmp/b.md",
				checksum: "bbb",
				domain_area: "computer_architecture",
				total_pages: 1,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [],
		};
		await ingestBundleIntoStore(store, docB, undefined, { useLlm: false });
		const tlbTopic = store.upsertTopic({
			title: "TLB Cache",
			canonical_key: "tlb-cache",
			summary: "Fast translation cache",
			document_id: "doc_b",
		});
		store.addTopicDomain(tlbTopic.id, "computer_architecture");

		// Seed approved prerequisite chain: virtual-memory -> page-tables -> tlb-cache
		const ptTopic = store.findTopicByCanonicalKey("doc_a", "page-tables")!;
		store.addRelation({
			source_topic_id: ptTopic.id,
			target_topic_id: tlbTopic.id,
			relation_type: "prerequisite_of",
			status: "approved",
		});

		const linkReport = await suggestCrossBookLinks(store, llm, "doc_a", "doc_b");
		assert.equal(linkReport.suggested_count, 1);
		assert.equal(linkReport.skipped_cycles, 1);
		assert.equal(linkReport.skipped_intrabook, 1);

		const pending = store.listRelations({ status: "suggested" });
		assert.equal(pending.length, 1);
		store.updateRelationStatus(pending[0]!.id, "approved");

		const vmTopic = store.findTopicByCanonicalKey("doc_a", "virtual-memory")!;
		// Record a slow attempt (>= 30s) so slow_topics and history context trigger
		commitStudyAttempt(store, {
			topic_id: vmTopic.id,
			mode_id: "practical_transfer",
			duration_ms: 42_000,
			self_rating: 2,
			ai_outcome: "partial",
			ai_score: 0.5,
			ai_feedback: "Slow lookup walk explanation",
		});

		const challenge = await generateStudyChallenge(store, llm, vmTopic.id, "interleaving");
		assert.match(challenge.prompt, /Compare Virtual Memory/);
		const lastLlmCallUserMsg = llm.calls[llm.calls.length - 1]!.messages[1]!.content;
		assert.match(lastLlmCallUserMsg, /TLB Cache/);
		assert.match(lastLlmCallUserMsg, /Slow lookup walk explanation/);

		await assert.rejects(
			() => generateStudyChallenge(store, llm, "top_nonexistent", "active_recall"),
			/Topic not found/,
		);

		const diag = getDiagnosticsReport(store);
		assert.equal(diag.slow_topics.length, 1);
		assert.equal(diag.slow_topics[0]!.topic_id, vmTopic.id);
	} finally {
		store.close();
	}
});

test("ingestBundleIntoStore skips malformed LLM relations and non-string domains without crashing", async () => {
	const store = new TutorStore(":memory:");
	try {
		const bundle = {
			schema_version: 1,
			document: {
				id: "doc_malformed",
				title: "Malformed Test",
				file_path: "/tmp/malformed.md",
				checksum: "ccc",
				domain_area: "operating_systems",
				total_pages: 1,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{
					id: "doc_malformed_c0000",
					chunk_index: 0,
					section_ref: "Intro",
					heading_path: ["Intro"],
					page_start: 1,
					page_end: 1,
					content: "OS acts as a resource manager.",
					char_count: 30,
					token_estimate: 8,
				},
			],
		};
		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					topics: [
						{ title: "Resource Manager", canonical_key: "resource-manager", summary: "OS role", domains: [null, 123, "systems"] },
					],
					relations: [
						{ source_key: "resource-manager" }, // missing target_key & relation_type
						{ target_key: "resource-manager", relation_type: "related_to" }, // missing source_key
						{ source_key: "resource-manager", target_key: "intro", relation_type: null }, // non-string relation_type
					],
				}),
			],
		});

		const report = await ingestBundleIntoStore(store, bundle, llm);
		assert.equal(report.topics_created, 1);
	} finally {
		store.close();
	}
});

test("ingestBundleIntoStore skips front-matter chunks when skipFrontMatter is true and normalizes snake_case titles", async () => {
	const store = new TutorStore(":memory:");
	try {
		const bundle = {
			schema_version: 1,
			document: {
				id: "doc_frontmatter",
				title: "OSTEP Book",
				file_path: "/tmp/ostep.md",
				checksum: "ddd",
				domain_area: "operating_systems",
				total_pages: 3,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{
					id: "doc_frontmatter_c0000",
					chunk_index: 0,
					section_ref: "Contents",
					heading_path: ["Contents"],
					page_start: 1,
					page_end: 1,
					content: "Chapter 1 ... Chapter 2 ...",
					char_count: 27,
					token_estimate: 7,
				},
				{
					id: "doc_frontmatter_c0001",
					chunk_index: 1,
					section_ref: "Preface",
					heading_path: ["Preface"],
					page_start: 2,
					page_end: 2,
					content: "Welcome to OSTEP.",
					char_count: 17,
					token_estimate: 5,
				},
				{
					id: "doc_frontmatter_c0002",
					chunk_index: 2,
					section_ref: "02 Introduction to Operating Systems",
					heading_path: ["02 Introduction to Operating Systems"],
					page_start: 3,
					page_end: 3,
					content: "Reliability and persistence are central.",
					char_count: 40,
					token_estimate: 10,
				},
			],
		};

		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					topics: [{ title: "system_reliability", canonical_key: "system-reliability", summary: "Fault tolerance." }],
					relations: [],
				}),
			],
		});

		const report = await ingestBundleIntoStore(store, bundle, llm, { skipFrontMatter: true });
		assert.equal(llm.calls.length, 1);
		assert.equal(report.chunks_skipped_front_matter, 2);
		assert.equal(report.topics_created, 1);
		const topic = store.findTopicByCanonicalKey("doc_frontmatter", "system-reliability")!;
		assert.equal(topic.title, "System Reliability");
	} finally {
		store.close();
	}
});

test("getDiagnosticsReport returns sorted FSRS due_reviews and due_count", () => {
	const store = new TutorStore(":memory:");
	try {
		const tOld = store.upsertTopic({ id: "t_old", title: "Old Overdue" });
		const tMid = store.upsertTopic({ id: "t_mid", title: "Mid Overdue" });
		const tFuture = store.upsertTopic({ id: "t_future", title: "Future Review" });
		for (const t of [tOld, tMid, tFuture]) {
			store.addTopicDomain(t.id, "operating_systems");
		}

		store.recordAttempt({
			topic_id: tOld.id,
			mode_id: "active_recall",
			timestamp: "2026-11-10T10:00:00Z",
			duration_ms: 5000,
			self_rating: 4,
		});
		store.recordAttempt({
			topic_id: tMid.id,
			mode_id: "active_recall",
			timestamp: "2026-11-28T10:00:00Z",
			duration_ms: 5000,
			self_rating: 4,
		});
		store.recordAttempt({
			topic_id: tFuture.id,
			mode_id: "active_recall",
			timestamp: "2026-12-06T10:00:00Z",
			duration_ms: 5000,
			self_rating: 4,
		});

		const diag = getDiagnosticsReport(store, { now: new Date("2026-12-06T12:00:00Z") });
		assert.equal(diag.due_count, 2);
		assert.equal(diag.due_reviews.length, 2);
		assert.equal(diag.due_reviews[0]!.topic_id, "t_old");
		assert.equal(diag.due_reviews[1]!.topic_id, "t_mid");
		assert.ok(diag.due_reviews[0]!.fsrs.overdue_days > diag.due_reviews[1]!.fsrs.overdue_days);
	} finally {
		store.close();
	}
});

test("Multi-book OSTEP <-> CSAPP: deterministic cross-linking, curation, and interleaving", async () => {
	const store = new TutorStore(":memory:");
	try {
		const ostepBundle = {
			schema_version: 1,
			document: {
				id: "doc_ostep",
				title: "OSTEP Virtualization",
				file_path: "/tmp/ostep.md",
				checksum: "ostep1",
				domain_area: "operating_systems",
				total_pages: 3,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{
					id: "ostep_c0",
					chunk_index: 0,
					section_ref: "Virtual Memory",
					heading_path: ["Virtual Memory"],
					page_start: 1,
					page_end: 1,
					content: "OS virtualizes memory per process.",
					char_count: 35,
					token_estimate: 8,
				},
				{
					id: "ostep_c1",
					chunk_index: 1,
					section_ref: "Page Tables",
					heading_path: ["Page Tables"],
					page_start: 2,
					page_end: 2,
					content: "Linear and multi-level page tables map virtual pages.",
					char_count: 53,
					token_estimate: 12,
				},
				{
					id: "ostep_c2",
					chunk_index: 2,
					section_ref: "TLB Caching",
					heading_path: ["TLB Caching"],
					page_start: 3,
					page_end: 3,
					content: "The TLB caches address translations in hardware.",
					char_count: 48,
					token_estimate: 10,
				},
			],
		};

		const csappBundle = {
			schema_version: 1,
			document: {
				id: "doc_csapp",
				title: "CSAPP Systems",
				file_path: "/tmp/csapp.md",
				checksum: "csapp1",
				domain_area: "computer_architecture",
				total_pages: 3,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{
					id: "csapp_c0",
					chunk_index: 0,
					section_ref: "Virtual Memory",
					heading_path: ["Virtual Memory"],
					page_start: 1,
					page_end: 1,
					content: "Hardware + OS cooperation for virtual address spaces.",
					char_count: 53,
					token_estimate: 12,
				},
				{
					id: "csapp_c1",
					chunk_index: 1,
					section_ref: "Multi-Level Page Tables",
					heading_path: ["Multi-Level Page Tables"],
					page_start: 2,
					page_end: 2,
					content: "Core i7 four-level page table walk.",
					char_count: 35,
					token_estimate: 9,
				},
				{
					id: "csapp_c2",
					chunk_index: 2,
					section_ref: "TLB Address Translation",
					heading_path: ["TLB Address Translation"],
					page_start: 3,
					page_end: 3,
					content: "TLB set index and tag lookup during address translation.",
					char_count: 56,
					token_estimate: 12,
				},
			],
		};

		await ingestBundleIntoStore(store, ostepBundle, undefined, { useLlm: false });
		await ingestBundleIntoStore(store, csappBundle, undefined, { useLlm: false });

		const linkReport = suggestCrossBookLinksDeterministic(store, "doc_ostep", "doc_csapp");
		assert.ok(linkReport.suggested_count >= 2);
		assert.ok(linkReport.candidates_evaluated >= 2);

		const suggested = store.listRelations({ status: "suggested" });
		assert.equal(suggested.length, linkReport.suggested_count);
		for (const rel of suggested) {
			const src = store.getTopic(rel.source_topic_id)!;
			const tgt = store.getTopic(rel.target_topic_id)!;
			assert.notEqual(src.document_id, tgt.document_id);
		}

		// Approve the Virtual Memory cross-book link and verify interleaving sees the neighbor from CSAPP
		const ostepVm = store.findTopicByCanonicalKey("doc_ostep", "virtual-memory")!;
		const vmRel = suggested.find(
			(r) => r.source_topic_id === ostepVm.id || r.target_topic_id === ostepVm.id,
		)!;
		assert.ok(vmRel);
		store.updateRelationStatus(vmRel.id, "approved");

		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					prompt: "Compare OSTEP Virtual Memory abstraction with CSAPP hardware address translation.",
					expected_points: ["OS policy vs hardware MMU"],
				}),
			],
		});
		const challenge = await generateStudyChallenge(store, llm, ostepVm.id, "interleaving");
		assert.match(challenge.prompt, /OSTEP.*CSAPP/);
		const promptUserMsg = llm.calls[0]!.messages[1]!.content;
		assert.match(promptUserMsg, /Virtual Memory/);
	} finally {
		store.close();
	}
});

test("Gap-targeted study: persists missing_concepts, prioritizes gap-relevant chunks, and clears gaps after mastery", async () => {
	const store = new TutorStore(":memory:");
	try {
		const bundle = {
			schema_version: 1,
			document: {
				id: "doc_gaps",
				title: "OSTEP Paging",
				file_path: "/tmp/gaps.md",
				checksum: "gaps1",
				domain_area: "operating_systems",
				total_pages: 5,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{ id: "c0", chunk_index: 0, section_ref: "Sec 1", heading_path: ["Sec 1"], page_start: 1, page_end: 1, content: "Basic paging overview.", char_count: 22, token_estimate: 6 },
				{ id: "c1", chunk_index: 1, section_ref: "Sec 2", heading_path: ["Sec 2"], page_start: 2, page_end: 2, content: "Address space layout and VPN bits.", char_count: 34, token_estimate: 9 },
				{ id: "c2", chunk_index: 2, section_ref: "Sec 3", heading_path: ["Sec 3"], page_start: 3, page_end: 3, content: "Valid and protection bits in PTE.", char_count: 33, token_estimate: 9 },
				{ id: "c3", chunk_index: 3, section_ref: "Sec 4", heading_path: ["Sec 4"], page_start: 4, page_end: 4, content: "On multiprocessors, TLB shootdown uses IPI interrupts to flush stale entries.", char_count: 77, token_estimate: 16 },
				{ id: "c4", chunk_index: 4, section_ref: "Sec 5", heading_path: ["Sec 5"], page_start: 5, page_end: 5, content: "ASID tags in hardware TLBs.", char_count: 27, token_estimate: 7 },
			],
		};
		await ingestBundleIntoStore(store, bundle, undefined, { useLlm: false });
		const topic = store.upsertTopic({
			id: "top_tlb_gaps",
			title: "TLB Multiprocessor Consistency",
			summary: "Keeping TLBs consistent across cores.",
			document_id: "doc_gaps",
		});
		for (const cid of ["c0", "c1", "c2", "c3", "c4"]) {
			store.linkTopicChunk(topic.id, cid, 1.0);
		}

		// Prioritized chunk selection puts chunk c3 into top 3 when TLB shootdown / IPI is an unresolved gap
		const linkedChunks = store.getChunksForTopic(topic.id);
		const selected = selectRelevantChunks(linkedChunks, ["TLB shootdown via IPI"], 3);
		assert.equal(selected.length, 3);
		assert.ok(selected.some((c) => c.id === "c3"));

		// Unresolved gap extraction accumulates and clears on strong success with empty missing_concepts
		store.recordAttempt({
			topic_id: topic.id,
			mode_id: "active_recall",
			timestamp: "2026-12-06T12:00:00Z",
			duration_ms: 10_000,
			self_rating: 2,
			ai_outcome: "partial",
			ai_score: 0.5,
			missing_concepts: ["TLB shootdown via IPI", "Stale cache flush"],
		});
		store.recordAttempt({
			topic_id: topic.id,
			mode_id: "self_explanation",
			timestamp: "2026-12-06T12:01:00Z",
			duration_ms: 9_000,
			self_rating: 2,
			ai_outcome: "partial",
			ai_score: 0.6,
			missing_concepts: ["tlb shootdown via ipi"],
		});
		assert.deepEqual(extractUnresolvedGaps(store.listAttempts({ topicId: topic.id })), [
			"Stale cache flush",
			"tlb shootdown via ipi",
		]);

		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					prompt: "How does the OS perform a TLB shootdown across cores using an IPI?",
					expected_points: ["IPI broadcast", "Invalidate stale TLB entries"],
				}),
			],
		});
		await generateStudyChallenge(store, llm, topic.id, "self_explanation");
		const sentUserMsg = llm.calls[0]!.messages[1]!.content;
		assert.match(sentUserMsg, /Unresolved Missing Concepts to Target:/);
		assert.match(sentUserMsg, /tlb shootdown via ipi/i);
		assert.match(sentUserMsg, /IPI interrupts to flush stale entries/);

		commitStudyAttempt(store, {
			topic_id: topic.id,
			mode_id: "practical_transfer",
			duration_ms: 8_000,
			self_rating: 4,
			ai_outcome: "success",
			ai_score: 0.92,
			missing_concepts: [],
		});
		assert.deepEqual(extractUnresolvedGaps(store.listAttempts({ topicId: topic.id })), []);
	} finally {
		store.close();
	}
});

test("Blind practice challenge instructs LLM not to reveal topic title", async () => {
	const store = new TutorStore(":memory:");
	try {
		const topic = store.upsertTopic({
			id: "top_blind_tlb",
			title: "Translation Lookaside Buffer",
			summary: "Hardware cache for page translations.",
		});
		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					prompt: "Why does a context switch between processes often require flushing or tagging cached translations?",
					expected_points: ["Address translation cache invalidation", "ASIDs"],
				}),
			],
		});
		const challenge = await generateStudyChallenge(store, llm, topic.id, "practical_transfer", {
			blind: true,
		});
		assert.equal(challenge.blind, true);
		assert.match(llm.calls[0]!.messages[0]!.content, /BLIND PRACTICE MODE/);
	} finally {
		store.close();
	}
});

test("suggestCrossBookLinks repairs misaligned JSON schema, resolves canonical keys, and tracks unknown IDs", async () => {
	const store = new TutorStore(":memory:");
	try {
		store.upsertDocumentBundle({
			schema_version: 1,
			document: {
				id: "doc_ostep_rep",
				title: "OSTEP",
				file_path: "/tmp/o.md",
				checksum: "o1",
				domain_area: "operating_systems",
				total_pages: 1,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [],
		});
		store.upsertDocumentBundle({
			schema_version: 1,
			document: {
				id: "doc_csapp_rep",
				title: "CSAPP",
				file_path: "/tmp/c.md",
				checksum: "c1",
				domain_area: "computer_architecture",
				total_pages: 1,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [],
		});
		const oTlb = store.upsertTopic({
			title: "TLB Miss",
			canonical_key: "tlb-miss",
			document_id: "doc_ostep_rep",
		});
		const cTlb = store.upsertTopic({
			title: "TLB Miss Handling",
			canonical_key: "tlb-miss-handling",
			document_id: "doc_csapp_rep",
		});

		const llm = new FakeLlmProvider({
			responses: [
				// Turn 1 mimics a single topic object instead of { links: [...] }
				JSON.stringify({ id: oTlb.id, title: oTlb.title }),
				// Repair turn returns schema-valid { links: [...] } with bracketed/canonical refs + one unknown ref
				JSON.stringify({
					links: [
						{
							source_topic_id: `[${oTlb.id}]`,
							target_topic_id: cTlb.canonical_key,
							relation_type: "related_to",
							confidence: 0.9,
							rationale: "Both cover TLB miss resolution",
						},
						{
							source_topic_id: "top_does_not_exist",
							target_topic_id: cTlb.id,
							relation_type: "related_to",
						},
					],
				}),
			],
		});

		const res = await suggestCrossBookLinks(store, llm, "doc_ostep_rep", "doc_csapp_rep");
		assert.equal(llm.calls.length, 2);
		assert.equal(res.suggested_count, 1);
		assert.equal(res.skipped_unknown, 1);
	} finally {
		store.close();
	}
});

test("ingestBundleIntoStore enforces per-chunk topic cap and prompt prioritizes coarse concepts + prerequisite_of edges", async () => {
	const store = new TutorStore(":memory:");
	try {
		const bundle = {
			schema_version: 1,
			document: {
				id: "doc_cap",
				title: "OSTEP TLB",
				file_path: "/tmp/tlb.md",
				checksum: "cap1",
				domain_area: "operating_systems",
				total_pages: 1,
				extracted_at: "2026-12-06T12:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{
					id: "c0",
					chunk_index: 0,
					section_ref: "TLB Bits",
					heading_path: ["TLB Bits"],
					page_start: 1,
					page_end: 1,
					content: "MIPS TLB entries contain VPN, PFN, ASID, Global, Dirty, and Valid bits.",
					char_count: 72,
					token_estimate: 18,
				},
			],
		};
		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					topics: [
						{ title: "Topic One", canonical_key: "topic-one", summary: "First" },
						{ title: "Topic Two", canonical_key: "topic-two", summary: "Second" },
						{ title: "Topic Three", canonical_key: "topic-three", summary: "Third" },
						{ title: "Topic Four", canonical_key: "topic-four", summary: "Fourth" },
						{ title: "Topic Five Too Noisy", canonical_key: "topic-five", summary: "Fifth" },
						{ title: "Topic Six Too Noisy", canonical_key: "topic-six", summary: "Sixth" },
					],
					relations: [],
				}),
			],
		});

		const report = await ingestBundleIntoStore(store, bundle, llm);
		assert.equal(report.topics_created, 4);
		assert.equal(store.findTopicByCanonicalKey("doc_cap", "topic-five"), null);
		const sysPrompt = llm.calls[0]!.messages[0]!.content;
		assert.match(sysPrompt, /at most 2-3 core/i);
		assert.match(sysPrompt, /homework/i);
		assert.match(sysPrompt, /prerequisite_of/);
	} finally {
		store.close();
	}
});

test("getGraphView centralizes bottleneck calculation, domains, document titles, and filters in engine", () => {
	const store = new TutorStore(":memory:");
	try {
		store.upsertDocumentBundle({
			schema_version: 1,
			document: {
				id: "doc_gv_a",
				title: "OSTEP",
				file_path: "/tmp/a.md",
				checksum: "gva",
				domain_area: "operating_systems",
				total_pages: 1,
				extracted_at: "2026-12-07T00:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [],
		});
		store.upsertDocumentBundle({
			schema_version: 1,
			document: {
				id: "doc_gv_b",
				title: "CSAPP",
				file_path: "/tmp/b.md",
				checksum: "gvb",
				domain_area: "computer_architecture",
				total_pages: 1,
				extracted_at: "2026-12-07T00:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [],
		});

		const t1 = store.upsertTopic({ id: "t_gv_1", title: "Root Prereq", document_id: "doc_gv_a" });
		const t2 = store.upsertTopic({ id: "t_gv_2", title: "Child OS", document_id: "doc_gv_a" });
		const t3 = store.upsertTopic({ id: "t_gv_3", title: "Arch Cache", document_id: "doc_gv_b" });
		store.addTopicDomain(t1.id, "operating_systems", 1);
		store.addTopicDomain(t2.id, "operating_systems", 1);
		store.addTopicDomain(t3.id, "computer_architecture", 1);
		store.addRelation({
			source_topic_id: t1.id,
			target_topic_id: t2.id,
			relation_type: "prerequisite_of",
			status: "approved",
		});
		store.addRelation({
			source_topic_id: t1.id,
			target_topic_id: t3.id,
			relation_type: "related_to",
			status: "suggested",
		});

		const fullView = getGraphView(store);
		assert.equal(fullView.documents.length, 2);
		assert.equal(fullView.nodes.length, 3);
		assert.equal(fullView.edges.length, 2);
		const n1 = fullView.nodes.find((n) => n.id === t1.id)!;
		assert.equal(n1.is_bottleneck, true);
		assert.equal(n1.downstream_count, 1);
		assert.equal(n1.document_title, "OSTEP");

		const docAView = getGraphView(store, { docFilter: "doc_gv_a" });
		assert.equal(docAView.nodes.length, 2);
		assert.equal(docAView.edges.length, 1);

		const archView = getGraphView(store, { domainFilter: "computer_architecture" });
		assert.equal(archView.nodes.length, 1);
		assert.equal(archView.nodes[0]!.document_title, "CSAPP");
	} finally {
		store.close();
	}
});

test("ingestBundleIntoStore supports resume mode with progress events and differentiates cross-book edge types", async () => {
	const store = new TutorStore(":memory:");
	try {
		const bundle = {
			schema_version: 1,
			document: {
				id: "doc_resume",
				title: "OSTEP Resume",
				file_path: "/tmp/res.md",
				checksum: "res1",
				domain_area: "operating_systems",
				total_pages: 2,
				extracted_at: "2026-12-07T00:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [
				{
					id: "res_c0",
					chunk_index: 0,
					section_ref: "Sec 1",
					heading_path: ["Sec 1"],
					page_start: 1,
					page_end: 1,
					content: "Paging basics.",
					char_count: 14,
					token_estimate: 4,
				},
				{
					id: "res_c1",
					chunk_index: 1,
					section_ref: "Sec 2",
					heading_path: ["Sec 2"],
					page_start: 2,
					page_end: 2,
					content: "TLB shootdown.",
					char_count: 14,
					token_estimate: 4,
				},
			],
		};

		const events1: Array<{ index: number; total: number; chunk_id: string }> = [];
		const llm1 = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					topics: [{ title: "Paging Basics", canonical_key: "paging-basics", summary: "Fixed pages" }],
					relations: [],
				}),
			],
		});
		const r1 = await ingestBundleIntoStore(store, bundle, llm1, {
			maxChunksForLlm: 1,
			onProgress: (ev) => events1.push({ index: ev.index, total: ev.total, chunk_id: ev.chunk_id }),
		});
		assert.equal(r1.topics_created, 1);
		assert.equal(r1.chunks_skipped_resumed, 0);
		assert.deepEqual(events1, [{ index: 1, total: 1, chunk_id: "res_c0" }]);

		// Second batch with resume: true skips res_c0 and processes res_c1
		const events2: Array<{ index: number; total: number; chunk_id: string }> = [];
		const llm2 = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					topics: [{ title: "TLB Shootdown", canonical_key: "tlb-shootdown", summary: "IPI flush" }],
					relations: [],
				}),
			],
		});
		const r2 = await ingestBundleIntoStore(store, bundle, llm2, {
			resume: true,
			maxChunksForLlm: 1,
			onProgress: (ev) => events2.push({ index: ev.index, total: ev.total, chunk_id: ev.chunk_id }),
		});
		assert.equal(r2.chunks_skipped_resumed, 1);
		assert.equal(r2.topics_created, 1);
		assert.equal(llm2.calls.length, 1);
		assert.deepEqual(events2, [{ index: 1, total: 1, chunk_id: "res_c1" }]);

		// Verify cross-book prompt explicitly contrasts deepens/contrasts_with/prerequisite_of vs related_to
		store.upsertDocumentBundle({
			schema_version: 1,
			document: {
				id: "doc_other",
				title: "CSAPP",
				file_path: "/tmp/c.md",
				checksum: "c2",
				domain_area: "computer_architecture",
				total_pages: 1,
				extracted_at: "2026-12-07T00:00:00Z",
				warnings: [],
			},
			toc: [],
			chunks: [],
		});
		store.upsertTopic({ title: "Core i7 MMU", canonical_key: "core-i7-mmu", document_id: "doc_other" });
		const linkLlm = new FakeLlmProvider({ responses: [JSON.stringify({ links: [] })] });
		await suggestCrossBookLinks(store, linkLlm, "doc_resume", "doc_other");
		const linkSys = linkLlm.calls[0]!.messages[0]!.content;
		assert.match(linkSys, /deepens/);
		assert.match(linkSys, /contrasts_with/);
		assert.match(linkSys, /avoid defaulting every link to `related_to`/i);
	} finally {
		store.close();
	}
});
