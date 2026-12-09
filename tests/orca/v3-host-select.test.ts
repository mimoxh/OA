import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectHostSetup, HostSelectionError } from "@/lib/orca/v3/host-select";

const c = (over: Record<string, unknown>) => ({ setupId: "s", setupRef: over.setupId as string ?? "s", instanceId: "i", online: true, dirExists: true, removedAt: null, managed: true, baseBranchTouchedAt: 0, runningWorkerCount: 0, ...over });
const sel = (candidates: Record<string, unknown>[], opts: Record<string, unknown> = {}) => selectHostSetup({ candidates: candidates.map(c) as never, ...opts });

describe("orca v3 host selection", () => {
  it("pinned beats every automatic preference", () => {
    const r = sel([{setupId:"bot",instanceId:"ibot",baseBranchTouchedAt:9,runningWorkerCount:0},{setupId:"pin",instanceId:"other",baseBranchTouchedAt:0,runningWorkerCount:9}], { pinnedSetupId:"pin", botInstanceId:"ibot" });
    assert.equal(r.selected.setupId,"pin"); assert.equal(r.reason,"pinned_default");
  });
  it("bot host beats newer base branch and load", () => {
    const r = sel([{setupId:"bot",instanceId:"ibot",baseBranchTouchedAt:-1,runningWorkerCount:9},{setupId:"other",instanceId:"x",baseBranchTouchedAt:9,runningWorkerCount:0}], { botInstanceId:"ibot" });
    assert.equal(r.selected.setupId,"bot"); assert.equal(r.reason,"same_host_as_bot");
  });
  it("newer base branch beats lower worker load", () => {
    const r = sel([{setupId:"new",baseBranchTouchedAt:2,runningWorkerCount:9},{setupId:"idle",baseBranchTouchedAt:1,runningWorkerCount:0}]);
    assert.equal(r.selected.setupId,"new"); assert.equal(r.reason,"newer_base_branch");
  });
  it("lower worker load beats stable order", () => {
    const r = sel([{setupId:"a",runningWorkerCount:9},{setupId:"z",runningWorkerCount:0}]);
    assert.equal(r.selected.setupId,"z"); assert.equal(r.reason,"lower_worker_load");
  });
  it("stable order uses setupRef when all higher rules tie", () => {
    const r = sel([{setupId:"idb",setupRef:"z"},{setupId:"ida",setupRef:"a"}]);
    assert.equal(r.selected.setupId,"ida"); assert.equal(r.reason,"stable_order");
  });
  it("returns each not-ready reason and never silently falls back when PINNED is not ready", () => {
    const rows=[c({setupId:"off",online:false}),c({setupId:"dir",dirExists:false}),c({setupId:"rm",removedAt:1}),c({setupId:"um",managed:false}),c({setupId:"ok"})];
    const r=selectHostSetup({candidates:rows as never});
    assert.deepEqual(r.candidates.filter(x=>!x.ready).map(x=>x.notReadyReason),["host_offline","dir_missing","removed","unmanaged"]);
    assert.throws(()=>selectHostSetup({candidates:rows as never,pinnedSetupId:"off"}),(e:unknown)=>e instanceof HostSelectionError&&e.code==="pinned_setup_not_ready"&&e.notReadyReason==="host_offline");
  });
  it("AUTO ignores a not-ready default and reports the automatic rule", () => {
    const r=sel([{setupId:"pin",online:false},{setupId:"other"}],{});
    assert.equal(r.selected.setupId,"other"); assert.equal(r.reason,"stable_order");
  });
  it("all candidates not ready throws no_ready_host_setup", () => {
    assert.throws(()=>sel([{setupId:"off",online:false},{setupId:"rm",removedAt:1}]),(e:unknown)=>e instanceof HostSelectionError&&e.code==="no_ready_host_setup");
  });
});
