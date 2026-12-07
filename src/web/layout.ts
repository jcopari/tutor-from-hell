import type { DomainRadarEntry, RelationStatus, RelationType } from "../core/index.ts";

export interface RadarAxisGeometry {
	domain_area: string;
	label: string;
	current_score: number;
	target_level: number;
	endX: number;
	endY: number;
	labelX: number;
	labelY: number;
	currentX: number;
	currentY: number;
	targetX: number;
	targetY: number;
}

export interface RadarGeometry {
	cx: number;
	cy: number;
	radius: number;
	rings: Array<{ ratio: number; polygon: string }>;
	axes: RadarAxisGeometry[];
	targetPolygon: string;
	currentPolygon: string;
}

/**
 * Compute polar coordinates for an N-axis career skill radar (default hexagon).
 */
export function computeRadarGeometry(
	entries: ReadonlyArray<DomainRadarEntry>,
	cx: number = 170,
	cy: number = 160,
	radius: number = 105,
): RadarGeometry {
	if (entries.length === 0) {
		return {
			cx,
			cy,
			radius,
			rings: [],
			axes: [],
			targetPolygon: "",
			currentPolygon: "",
		};
	}

	const count = entries.length;
	const angleAt = (idx: number): number => -Math.PI / 2 + (idx * 2 * Math.PI) / count;
	const pt = (r: number, angle: number): [number, number] => [
		Number((cx + r * Math.cos(angle)).toFixed(2)),
		Number((cy + r * Math.sin(angle)).toFixed(2)),
	];

	const rings = [0.25, 0.5, 0.75, 1.0].map((ratio) => {
		const pts = entries.map((_, idx) => {
			const [x, y] = pt(radius * ratio, angleAt(idx));
			return `${x},${y}`;
		});
		return { ratio, polygon: pts.join(" ") };
	});

	const targetPts: string[] = [];
	const currentPts: string[] = [];
	const axes: RadarAxisGeometry[] = entries.map((entry, idx) => {
		const angle = angleAt(idx);
		const [endX, endY] = pt(radius, angle);
		const [labelX, labelY] = pt(radius + 24, angle);
		const targetRatio = Math.max(0, Math.min(1, entry.target_level));
		const currentRatio = Math.max(0, Math.min(1, entry.current_score));
		const [targetX, targetY] = pt(radius * targetRatio, angle);
		const [currentX, currentY] = pt(radius * currentRatio, angle);

		targetPts.push(`${targetX},${targetY}`);
		currentPts.push(`${currentX},${currentY}`);

		return {
			domain_area: entry.domain_area,
			label: entry.label,
			current_score: entry.current_score,
			target_level: entry.target_level,
			endX,
			endY,
			labelX,
			labelY,
			currentX,
			currentY,
			targetX,
			targetY,
		};
	});

	return {
		cx,
		cy,
		radius,
		rings,
		axes,
		targetPolygon: targetPts.join(" "),
		currentPolygon: currentPts.join(" "),
	};
}

export interface LayoutNodeInput {
	id: string;
}

export interface LayoutEdgeInput {
	source_topic_id: string;
	target_topic_id: string;
	relation_type: RelationType;
	status: RelationStatus;
}

export interface NodePosition {
	x: number;
	y: number;
}

/**
 * Deterministic layered DAG layout over prerequisite_of and part_of edges.
 * Prerequisites sit in upper layers (smaller y) and dependents flow downward.
 */
export function computeGraphLayout(
	nodes: ReadonlyArray<LayoutNodeInput>,
	edges: ReadonlyArray<LayoutEdgeInput>,
): Map<string, NodePosition> {
	const positions = new Map<string, NodePosition>();
	if (nodes.length === 0) return positions;

	const idSet = new Set(nodes.map((n) => n.id));
	const inDegree = new Map<string, number>();
	const adj = new Map<string, string[]>();
	for (const id of idSet) {
		inDegree.set(id, 0);
		adj.set(id, []);
	}

	const seen = new Set<string>();
	for (const edge of edges) {
		if (edge.status === "rejected") continue;
		if (edge.relation_type !== "prerequisite_of" && edge.relation_type !== "part_of") {
			continue;
		}
		if (!idSet.has(edge.source_topic_id) || !idSet.has(edge.target_topic_id)) continue;
		if (edge.source_topic_id === edge.target_topic_id) continue;

		// For part_of (child -> section), put parent/section above child visually;
		// for prerequisite_of (prereq -> target), put prereq above target.
		const from = edge.relation_type === "part_of" ? edge.target_topic_id : edge.source_topic_id;
		const to = edge.relation_type === "part_of" ? edge.source_topic_id : edge.target_topic_id;
		const key = `${from}\u0000${to}`;
		if (seen.has(key)) continue;
		seen.add(key);

		adj.get(from)!.push(to);
		inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
	}

	const levelOf = new Map<string, number>();
	const queue: string[] = [];
	for (const [id, deg] of inDegree) {
		if (deg === 0) {
			levelOf.set(id, 0);
			queue.push(id);
		}
	}
	queue.sort();

	while (queue.length > 0) {
		const current = queue.shift()!;
		const curLevel = levelOf.get(current) ?? 0;
		for (const next of adj.get(current) ?? []) {
			levelOf.set(next, Math.max(levelOf.get(next) ?? 0, curLevel + 1));
			const updated = (inDegree.get(next) ?? 0) - 1;
			inDegree.set(next, updated);
			if (updated === 0) {
				queue.push(next);
			}
		}
		queue.sort();
	}

	// Place any unvisited nodes (e.g., cycle remnants) on bottom layer deterministically.
	let maxLevel = 0;
	for (const lvl of levelOf.values()) {
		if (lvl > maxLevel) maxLevel = lvl;
	}
	for (const node of nodes) {
		if (!levelOf.has(node.id)) {
			levelOf.set(node.id, maxLevel + 1);
		}
	}

	const layers = new Map<number, string[]>();
	for (const node of nodes) {
		const lvl = levelOf.get(node.id) ?? 0;
		const list = layers.get(lvl);
		if (list) list.push(node.id);
		else layers.set(lvl, [node.id]);
	}

	const xGap = 210;
	const yGap = 135;
	const maxPerRow = 6;
	let rowCursor = 0;

	const sortedLevels = [...layers.keys()].sort((a, b) => a - b);
	for (const lvl of sortedLevels) {
		const ids = layers.get(lvl)!.sort();
		for (let offset = 0; offset < ids.length; offset += maxPerRow) {
			const slice = ids.slice(offset, offset + maxPerRow);
			const totalWidth = (slice.length - 1) * xGap;
			const startX = -totalWidth / 2;
			const y = rowCursor * yGap;
			slice.forEach((id, idx) => {
				positions.set(id, {
					x: Math.round(startX + idx * xGap),
					y: Math.round(y),
				});
			});
			rowCursor++;
		}
	}

	return positions;
}
