import type { RelationStatus, RelationType } from "./types.ts";

/**
 * Normalize a topic title into a deterministic canonical key for deduplication.
 */
export function canonicalizeKey(title: string): string {
	const stripped = title
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return stripped || "topic";
}

const UPPERCASE_ACRONYMS = new Set([
	"os",
	"cpu",
	"tlb",
	"api",
	"io",
	"sql",
	"tcp",
	"ip",
	"udp",
	"http",
	"ram",
	"ssd",
	"hdd",
	"raid",
	"mlfq",
	"fifo",
	"sjf",
	"lde",
	"lru",
	"pid",
	"pte",
	"mmu",
	"vm",
	"vmm",
	"afs",
	"nfs",
	"posix",
	"unix",
	"id",
	"ssa",
	"ast",
	"ir",
	"dag",
	"fsrs",
]);

const MINOR_TITLE_WORDS = new Set(["in", "of", "on", "to", "for", "and", "the", "a", "an", "by", "with"]);

/**
 * Convert snake_case LLM titles (e.g. `abstraction_in_os_design`) into readable Title Case,
 * while leaving human-formatted titles untouched.
 */
export function normalizeTopicTitle(rawTitle: string): string {
	const trimmed = rawTitle.trim();
	if (!trimmed || !trimmed.includes("_") || trimmed.includes(" ")) {
		return trimmed;
	}
	const parts = trimmed.split(/_+/).filter(Boolean);
	if (parts.length === 0) return trimmed;
	return parts
		.map((part, idx) => {
			const lower = part.toLowerCase();
			if (UPPERCASE_ACRONYMS.has(lower)) {
				return lower.toUpperCase();
			}
			if (idx > 0 && MINOR_TITLE_WORDS.has(lower)) {
				return lower;
			}
			return lower.charAt(0).toUpperCase() + lower.slice(1);
		})
		.join(" ");
}

const FRONT_MATTER_LEAF_RE =
	/^(?:table\s+of\s+)?contents$|^preface$|^foreword$|^acknowledg(?:e)?ments?$|^index$|^colophon$|^about\s+the\s+authors?$|^bibliography$|^references$/i;

/**
 * Identify non-content book sections (TOC, Preface, Index) so batch LLM extraction can skip them.
 */
export function isFrontMatterSection(sectionRef: string): boolean {
	const leaf = sectionRef.split(">").pop()?.trim() ?? "";
	return FRONT_MATTER_LEAF_RE.test(leaf);
}

export interface PrereqEdgeLike {
	source_topic_id: string;
	target_topic_id: string;
	relation_type: RelationType;
	status: RelationStatus;
}

/**
 * Check whether adding an acyclic hierarchy/dependency edge (`prerequisite_of` or `part_of`)
 * introduces a cycle among non-rejected edges of that same relation type.
 */
export function wouldCreateRelationCycle(
	edges: ReadonlyArray<PrereqEdgeLike>,
	sourceId: string,
	targetId: string,
	relationType: RelationType = "prerequisite_of",
): boolean {
	if (sourceId === targetId) {
		return true;
	}

	const adj = new Map<string, string[]>();
	for (const edge of edges) {
		if (edge.relation_type !== relationType || edge.status === "rejected") {
			continue;
		}
		const list = adj.get(edge.source_topic_id);
		if (list) {
			list.push(edge.target_topic_id);
		} else {
			adj.set(edge.source_topic_id, [edge.target_topic_id]);
		}
	}

	// Adding sourceId -> targetId creates a cycle iff sourceId is already reachable from targetId.
	const visited = new Set<string>();
	const stack = [targetId];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current === sourceId) {
			return true;
		}
		if (visited.has(current)) {
			continue;
		}
		visited.add(current);
		const neighbors = adj.get(current);
		if (neighbors) {
			for (const next of neighbors) {
				if (!visited.has(next)) {
					stack.push(next);
				}
			}
		}
	}
	return false;
}

/**
 * Check whether adding a `prerequisite_of` edge (source -> target) introduces a cycle
 * among non-rejected prerequisite edges.
 * Semantics: `source_topic_id` is a prerequisite of `target_topic_id`.
 */
export function wouldCreatePrerequisiteCycle(
	edges: ReadonlyArray<PrereqEdgeLike>,
	sourceId: string,
	targetId: string,
): boolean {
	return wouldCreateRelationCycle(edges, sourceId, targetId, "prerequisite_of");
}

/**
 * Deterministic topological sort (Kahn's algorithm) over topicIds using prerequisite edges.
 * If a pre-existing cycle exists in external data, remaining nodes are appended deterministically.
 */
export function topologicalSortTopics(
	topicIds: ReadonlyArray<string>,
	prereqEdges: ReadonlyArray<{ source_topic_id: string; target_topic_id: string }>,
): string[] {
	const idSet = new Set(topicIds);
	const inDegree = new Map<string, number>();
	const adj = new Map<string, string[]>();

	for (const id of idSet) {
		inDegree.set(id, 0);
		adj.set(id, []);
	}

	const seenEdge = new Set<string>();
	for (const edge of prereqEdges) {
		if (!idSet.has(edge.source_topic_id) || !idSet.has(edge.target_topic_id)) {
			continue;
		}
		if (edge.source_topic_id === edge.target_topic_id) {
			continue;
		}
		const edgeKey = `${edge.source_topic_id}\u0000${edge.target_topic_id}`;
		if (seenEdge.has(edgeKey)) {
			continue;
		}
		seenEdge.add(edgeKey);
		adj.get(edge.source_topic_id)!.push(edge.target_topic_id);
		inDegree.set(edge.target_topic_id, (inDegree.get(edge.target_topic_id) ?? 0) + 1);
	}

	const ready: string[] = [];
	for (const [id, deg] of inDegree) {
		if (deg === 0) {
			ready.push(id);
		}
	}
	ready.sort();

	const ordered: string[] = [];
	while (ready.length > 0) {
		const current = ready.shift()!;
		ordered.push(current);
		const neighbors = adj.get(current) ?? [];
		for (const next of neighbors) {
			const updated = (inDegree.get(next) ?? 0) - 1;
			inDegree.set(next, updated);
			if (updated === 0) {
				ready.push(next);
			}
		}
		ready.sort();
	}

	if (ordered.length < idSet.size) {
		const placed = new Set(ordered);
		const remaining = [...idSet].filter((id) => !placed.has(id)).sort();
		ordered.push(...remaining);
	}

	return ordered;
}

/**
 * Compute transitive downstream dependents for every prerequisite node.
 */
export function computeDownstreamDependents(
	prereqEdges: ReadonlyArray<{ source_topic_id: string; target_topic_id: string }>,
): Map<string, Set<string>> {
	const adj = new Map<string, string[]>();
	const allSources = new Set<string>();

	for (const edge of prereqEdges) {
		if (edge.source_topic_id === edge.target_topic_id) {
			continue;
		}
		allSources.add(edge.source_topic_id);
		const list = adj.get(edge.source_topic_id);
		if (list) {
			list.push(edge.target_topic_id);
		} else {
			adj.set(edge.source_topic_id, [edge.target_topic_id]);
		}
	}

	const result = new Map<string, Set<string>>();
	for (const root of allSources) {
		const reachable = new Set<string>();
		const stack = [...(adj.get(root) ?? [])];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node === root || reachable.has(node)) {
				continue;
			}
			reachable.add(node);
			for (const next of adj.get(node) ?? []) {
				if (!reachable.has(next)) {
					stack.push(next);
				}
			}
		}
		result.set(root, reachable);
	}

	return result;
}

export interface CrossBookCandidate {
	source_topic_id: string;
	target_topic_id: string;
	relation_type: RelationType;
	confidence: number;
	rationale: string;
	matched_tokens: string[];
}

const CROSS_BOOK_STOPWORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"into",
	"of",
	"in",
	"on",
	"to",
	"a",
	"an",
	"by",
	"chapter",
	"section",
	"introduction",
	"overview",
	"part",
	"handling",
	"basic",
	"using",
	"structure",
	"analysis",
	"example",
	"end",
	"issue",
	"solution",
	"cost",
	"size",
	"rate",
	"measurement",
	"symbol",
	"integration",
	"faster",
	"smaller",
	"intro",
]);

function stemToken(tok: string): string {
	if (tok.length > 4 && tok.endsWith("ies")) {
		return tok.slice(0, -3) + "y";
	}
	if (
		tok.length > 4 &&
		(tok.endsWith("sses") || tok.endsWith("shes") || tok.endsWith("xes"))
	) {
		return tok.slice(0, -2);
	}
	if (
		tok.length > 3 &&
		tok.endsWith("s") &&
		!tok.endsWith("ss") &&
		!tok.endsWith("us") &&
		!tok.endsWith("is")
	) {
		return tok.slice(0, -1);
	}
	return tok;
}

function extractTopicTokens(title: string, canonicalKey: string): string[] {
	const parts = [canonicalizeKey(canonicalKey), canonicalizeKey(title)];
	const seen = new Set<string>();
	for (const part of parts) {
		for (const rawTok of part.split("-")) {
			const tok = stemToken(rawTok);
			if (tok.length < 2 || CROSS_BOOK_STOPWORDS.has(tok) || CROSS_BOOK_STOPWORDS.has(rawTok)) {
				continue;
			}
			seen.add(tok);
		}
	}
	return [...seen];
}

/**
 * Deterministically rank candidate cross-book concept links using canonical keys and token overlap.
 */
export function findCrossBookCandidates(
	topicsA: ReadonlyArray<{ id: string; title: string; canonical_key: string; summary?: string }>,
	topicsB: ReadonlyArray<{ id: string; title: string; canonical_key: string; summary?: string }>,
	opts: { minScore?: number; maxLinks?: number; excludeTopicIds?: ReadonlySet<string> } = {},
): CrossBookCandidate[] {
	const minScore = opts.minScore ?? 0.34;
	const maxLinks = opts.maxLinks ?? 25;
	const exclude = opts.excludeTopicIds;

	const tokensB = topicsB
		.filter((b) => !exclude?.has(b.id))
		.map((b) => ({
			topic: b,
			key: canonicalizeKey(b.canonical_key || b.title),
			tokens: extractTopicTokens(b.title, b.canonical_key),
		}));

	const candidates: CrossBookCandidate[] = [];
	for (const a of topicsA) {
		if (exclude?.has(a.id)) continue;
		const keyA = canonicalizeKey(a.canonical_key || a.title);
		const tokA = extractTopicTokens(a.title, a.canonical_key);
		if (tokA.length === 0) continue;
		const setA = new Set(tokA);

		for (const entryB of tokensB) {
			if (a.id === entryB.topic.id || entryB.tokens.length === 0) continue;
			const setB = new Set(entryB.tokens);
			const aHit = setA.has("hit") && !setA.has("miss");
			const aMiss = setA.has("miss") && !setA.has("hit");
			const bHit = setB.has("hit") && !setB.has("miss");
			const bMiss = setB.has("miss") && !setB.has("hit");
			if ((aHit && bMiss) || (aMiss && bHit)) continue;
			const matched = tokA.filter((t) => setB.has(t)).sort();
			if (matched.length === 0) continue;

			let score: number;
			if (keyA === entryB.key) {
				score = 0.95;
			} else {
				const unionSize = new Set([...setA, ...setB]).size;
				const jaccard = matched.length / unionSize;
				const minLen = Math.min(setA.size, setB.size);
				const overlap = matched.length / minLen;
				score = 0.45 * jaccard + 0.55 * overlap;
				if (matched.length === minLen) {
					score = Math.min(0.9, score + 0.15);
				}
			}

			if (score >= minScore) {
				candidates.push({
					source_topic_id: a.id,
					target_topic_id: entryB.topic.id,
					relation_type: "related_to",
					confidence: Number(score.toFixed(2)),
					rationale: `Shared concept terms: ${matched.join(", ")}`,
					matched_tokens: matched,
				});
			}
		}
	}

	candidates.sort((x, y) => {
		if (y.confidence !== x.confidence) return y.confidence - x.confidence;
		const srcCmp = x.source_topic_id.localeCompare(y.source_topic_id);
		if (srcCmp !== 0) return srcCmp;
		return x.target_topic_id.localeCompare(y.target_topic_id);
	});

	return candidates.slice(0, maxLinks);
}

/**
 * Collect strict prerequisite ancestors of `targetTopicId` over approved `prerequisite_of` edges,
 * ordered foundational-first via topological sort.
 */
export function collectPrerequisiteAncestors(
	targetTopicId: string,
	edges: ReadonlyArray<PrereqEdgeLike>,
): string[] {
	const reverseAdj = new Map<string, string[]>();
	const approvedEdges: PrereqEdgeLike[] = [];
	for (const edge of edges) {
		if (edge.relation_type !== "prerequisite_of" || edge.status !== "approved") continue;
		if (edge.source_topic_id === edge.target_topic_id) continue;
		approvedEdges.push(edge);
		const list = reverseAdj.get(edge.target_topic_id);
		if (list) list.push(edge.source_topic_id);
		else reverseAdj.set(edge.target_topic_id, [edge.source_topic_id]);
	}

	const ancestors = new Set<string>();
	const queue: string[] = [...(reverseAdj.get(targetTopicId) ?? [])];
	while (queue.length > 0) {
		const curr = queue.shift()!;
		if (curr === targetTopicId || ancestors.has(curr)) continue;
		ancestors.add(curr);
		for (const parent of reverseAdj.get(curr) ?? []) {
			if (!ancestors.has(parent) && parent !== targetTopicId) {
				queue.push(parent);
			}
		}
	}

	if (ancestors.size === 0) return [];
	const subEdges = approvedEdges.filter(
		(e) => ancestors.has(e.source_topic_id) && ancestors.has(e.target_topic_id),
	);
	return topologicalSortTopics([...ancestors], subEdges);
}
