import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CAREER_GOALS, type DomainRadarEntry } from "../src/core/index.ts";
import { TutorStore } from "../src/store/sqlite.ts";
import {
	computeGraphLayout,
	computeRadarGeometry,
	handleApiRequest,
	renderDashboardHtml,
} from "../src/web/index.ts";

test("computeRadarGeometry generates concentric rings, 6 axes, and target/current polygons", () => {
	const entries: DomainRadarEntry[] = DEFAULT_CAREER_GOALS.map((g, idx) => ({
		domain_area: g.domain_area,
		label: g.label,
		current_score: Math.min(1, 0.2 + idx * 0.1),
		target_level: g.target_level,
		gap: Math.max(0, g.target_level - (0.2 + idx * 0.1)),
		weight: g.weight,
		topic_count: 5,
		practiced_count: idx,
		weakest_topic_ids: [],
	}));

	const geom = computeRadarGeometry(entries, 150, 150, 100);
	assert.equal(geom.rings.length, 4);
	assert.equal(geom.axes.length, 6);
	for (const axis of geom.axes) {
		assert.ok(Number.isFinite(axis.endX) && Number.isFinite(axis.endY));
		assert.ok(Number.isFinite(axis.labelX) && Number.isFinite(axis.labelY));
		assert.ok(Number.isFinite(axis.currentX) && Number.isFinite(axis.currentY));
		assert.ok(Number.isFinite(axis.targetX) && Number.isFinite(axis.targetY));
	}
	assert.equal(geom.targetPolygon.split(" ").length, 6);
	assert.equal(geom.currentPolygon.split(" ").length, 6);

	const emptyGeom = computeRadarGeometry([], 150, 150, 100);
	assert.equal(emptyGeom.axes.length, 0);
	assert.equal(emptyGeom.targetPolygon, "");
});

test("computeGraphLayout places prerequisite layers before dependents without overlapping coordinates", () => {
	const nodes = [{ id: "root" }, { id: "mid" }, { id: "leaf" }, { id: "iso" }];
	const edges = [
		{ source_topic_id: "root", target_topic_id: "mid", relation_type: "prerequisite_of" as const, status: "approved" as const },
		{ source_topic_id: "mid", target_topic_id: "leaf", relation_type: "prerequisite_of" as const, status: "approved" as const },
		// Cyclic related_to edge must not break layout
		{ source_topic_id: "leaf", target_topic_id: "root", relation_type: "related_to" as const, status: "approved" as const },
	];

	const positions = computeGraphLayout(nodes, edges);
	assert.equal(positions.size, 4);

	const rootPos = positions.get("root")!;
	const midPos = positions.get("mid")!;
	const leafPos = positions.get("leaf")!;
	assert.ok(rootPos.y < midPos.y);
	assert.ok(midPos.y < leafPos.y);

	const coordSet = new Set<string>();
	for (const pos of positions.values()) {
		assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
		const key = `${pos.x},${pos.y}`;
		assert.equal(coordSet.has(key), false, `Duplicate coordinate ${key}`);
		coordSet.add(key);
	}

	assert.equal(computeGraphLayout([], []).size, 0);
});

test("renderDashboardHtml produces self-contained offline HTML5 with required visualizer controls", () => {
	const html = renderDashboardHtml();
	assert.match(html, /^<!DOCTYPE html>/i);
	assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i);
	for (const requiredId of [
		'id="radar-svg"',
		'id="graph-svg"',
		'id="inspector"',
		'id="diagnostics"',
		'id="filter-doc"',
		'id="filter-domain"',
	]) {
		assert.ok(html.includes(requiredId), `Missing ${requiredId}`);
	}
	assert.ok(html.includes("prerequisite_of"));
	assert.ok(html.includes("suggested"));

	const store = new TutorStore(":memory:");
	try {
		const res = handleApiRequest(store, "GET", "/");
		assert.equal(res.status, 200);
		assert.ok(res.body.includes('id="radar-svg"'));
	} finally {
		store.close();
	}
});
