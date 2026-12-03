// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type {
  ConfirmSkillReviewDraftRequest,
  ConfirmSkillReviewDraftResult,
  CreateGitSkillReviewDraftsRequest,
  CreateGitSkillReviewDraftsResponse,
  CreateSkillPackageRequest,
  CreateSkillDialogueDraftRequest,
  CommitSkillLibraryVersionRequest,
  CommitSkillLibraryVersionResult,
  PublishSkillLibraryUpdateProposalResult,
  PublishSkillLibraryUpdateProposalsResult,
  DistillSessionSkillRequest,
  ImportSkillFromGitRequest,
  RollbackSkillLibraryVersionRequest,
  GitSkillRepositoryInspection,
  JiuwenSwarmSkillsResponse,
  InspectGitSkillRepositoryRequest,
  MergeSkillReviewDraftsRequest,
  SkillDeletionImpact,
  SkillDescriptor,
  SkillDraft,
  SkillDetail,
  SkillLibrary,
  SkillLibraryDiff,
  SkillLibrarySearchRequest,
  SkillLibrarySearchResult,
  SkillLibraryUpdateProposal,
  SkillLibraryVersion,
  SkillLibraryVersionSkillFileContent,
  SkillLibraryVersionSkillPackage,
  SkillResourceContent,
  SkillReviewDraft,
  SkillReviewDraftSummary,
  SkillVersionSnapshot,
  SkillVersionSummary,
  UpdateSkillFileRequest,
  UpdateSkillRequest,
} from "@sciencediscovery/schema";

import { SettingsApiClient } from "./settings.js";

export class SkillsApiClient extends SettingsApiClient {
  listSkills(): Promise<SkillDescriptor[]> {
    return this.request("/api/skills");
  }

  /** The agent backend, and with JiuwenSwarm the skills installed there (ScienceDiscovery's and its own). */
  listJiuwenSwarmSkills(): Promise<JiuwenSwarmSkillsResponse> {
    return this.request("/api/jiuwenswarm/skills");
  }

  /** The UI's language becomes JiuwenSwarm's (its prompt, and the language it asks the model to answer in). */
  setJiuwenSwarmLanguage(language: "en" | "zh-CN"): Promise<{ applied: boolean; language: string }> {
    return this.request("/api/jiuwenswarm/language", { body: JSON.stringify({ language }), method: "PUT" });
  }

  setJiuwenSwarmSkillEnabled(name: string, enabled: boolean): Promise<{ enabled: boolean; name: string }> {
    return this.request(`/api/jiuwenswarm/skills/${encodeURIComponent(name)}`, { body: JSON.stringify({ enabled }), method: "PUT" });
  }

  listSkillLibraries(): Promise<SkillLibrary[]> {
    return this.request("/api/skill-libraries");
  }

  createSkillLibrary(body: { id?: string; name?: string } = {}): Promise<SkillLibrary> {
    return this.request("/api/skill-libraries", { body: JSON.stringify(body), method: "POST" });
  }

  searchSkillLibraries(body: SkillLibrarySearchRequest): Promise<SkillLibrarySearchResult> {
    return this.request("/api/skill-libraries/search", { body: JSON.stringify(body), method: "POST" });
  }

  getSkillLibrary(libraryId: string): Promise<SkillLibrary> {
    return this.request(`/api/skill-libraries/${encodeURIComponent(libraryId)}`);
  }

  listSkillLibraryVersions(libraryId: string): Promise<SkillLibraryVersion[]> {
    return this.request(`/api/skill-libraries/${encodeURIComponent(libraryId)}/versions`);
  }

  commitSkillLibraryVersion(
    libraryId: string,
    body: CommitSkillLibraryVersionRequest,
  ): Promise<CommitSkillLibraryVersionResult> {
    return this.request(`/api/skill-libraries/${encodeURIComponent(libraryId)}/versions`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  getSkillLibraryVersion(libraryId: string, versionId: string): Promise<SkillLibraryVersion> {
    return this.request(
      `/api/skill-libraries/${encodeURIComponent(libraryId)}/versions/${encodeURIComponent(versionId)}`,
    );
  }

  getSkillLibraryVersionSkill(
    libraryId: string,
    versionId: string,
    skillId: string,
  ): Promise<SkillLibraryVersionSkillPackage> {
    return this.request([
      `/api/skill-libraries/${encodeURIComponent(libraryId)}`,
      `/versions/${encodeURIComponent(versionId)}`,
      `/skills/${encodeURIComponent(skillId)}`,
    ].join(""));
  }

  getSkillLibraryVersionSkillFile(
    libraryId: string,
    versionId: string,
    skillId: string,
    path: string,
  ): Promise<SkillLibraryVersionSkillFileContent> {
    return this.request([
      `/api/skill-libraries/${encodeURIComponent(libraryId)}`,
      `/versions/${encodeURIComponent(versionId)}`,
      `/skills/${encodeURIComponent(skillId)}`,
      `/files/${encodeURIComponent(path)}`,
    ].join(""));
  }

  diffSkillLibraryVersions(libraryId: string, fromVersionId: string, toVersionId: string): Promise<SkillLibraryDiff> {
    return this.request([
      `/api/skill-libraries/${encodeURIComponent(libraryId)}`,
      `/versions/${encodeURIComponent(fromVersionId)}`,
      `/diff/${encodeURIComponent(toVersionId)}`,
    ].join(""));
  }

  rollbackSkillLibrary(
    libraryId: string,
    body: RollbackSkillLibraryVersionRequest,
  ): Promise<CommitSkillLibraryVersionResult> {
    return this.request(`/api/skill-libraries/${encodeURIComponent(libraryId)}/rollback`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  listSkillLibraryProposals(libraryId?: string): Promise<SkillLibraryUpdateProposal[]> {
    const query = libraryId ? `?libraryId=${encodeURIComponent(libraryId)}` : "";
    return this.request(`/api/skill-library-proposals${query}`);
  }

  publishSkillLibraryProposal(proposalId: string): Promise<PublishSkillLibraryUpdateProposalResult> {
    return this.request(`/api/skill-library-proposals/${encodeURIComponent(proposalId)}/publish`, { method: "POST" });
  }

  publishSkillLibraryProposals(proposalIds: string[]): Promise<PublishSkillLibraryUpdateProposalsResult> {
    return this.request("/api/skill-library-proposals/publish", {
      body: JSON.stringify({ proposalIds }),
      method: "POST",
    });
  }

  rejectSkillLibraryProposal(proposalId: string): Promise<SkillLibraryUpdateProposal> {
    return this.request(`/api/skill-library-proposals/${encodeURIComponent(proposalId)}/reject`, { method: "POST" });
  }

  getSkill(skillId: string): Promise<SkillDetail> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}`);
  }

  listSkillVersions(skillId: string): Promise<SkillVersionSummary[]> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}/versions`);
  }

  getSkillVersion(skillId: string, versionId: string): Promise<SkillVersionSnapshot> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}/versions/${encodeURIComponent(versionId)}`);
  }

  updateSkillFile(skillId: string, path: string, body: UpdateSkillFileRequest): Promise<SkillDetail> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}/files/${encodeURIComponent(path)}`, {
      body: JSON.stringify(body),
      method: "PUT",
    });
  }

  createSkill(body: CreateSkillPackageRequest): Promise<SkillDetail> {
    return this.request("/api/skills", { body: JSON.stringify(body), method: "POST" });
  }

  listSkillReviewDrafts(): Promise<SkillReviewDraftSummary[]> {
    return this.request("/api/skill-review-drafts");
  }

  getSkillReviewDraft(draftId: string): Promise<SkillReviewDraft> {
    return this.request(`/api/skill-review-drafts/${encodeURIComponent(draftId)}`);
  }

  confirmSkillReviewDraft(draftId: string, body: ConfirmSkillReviewDraftRequest): Promise<ConfirmSkillReviewDraftResult> {
    return this.request(`/api/skill-review-drafts/${encodeURIComponent(draftId)}/confirm`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  discardSkillReviewDraft(draftId: string): Promise<{ discarded: string }> {
    return this.request(`/api/skill-review-drafts/${encodeURIComponent(draftId)}`, { method: "DELETE" });
  }

  mergeSkillReviewDrafts(body: MergeSkillReviewDraftsRequest): Promise<SkillReviewDraftSummary> {
    return this.request("/api/skill-review-drafts/merge", {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  updateSkill(skillId: string, body: UpdateSkillRequest): Promise<SkillDetail> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}`, {
      body: JSON.stringify(body),
      method: "PUT",
    });
  }

  importSkill(file: File): Promise<SkillDetail> {
    const body = new FormData();
    body.set("file", file);
    return this.request("/api/skills/import", { body, method: "POST" });
  }

  importSkillFromGit(body: ImportSkillFromGitRequest): Promise<SkillDetail> {
    return this.request("/api/skills/import-git", { body: JSON.stringify(body), method: "POST" });
  }

  inspectGitSkillRepository(body: InspectGitSkillRepositoryRequest): Promise<GitSkillRepositoryInspection> {
    return this.request("/api/skills/import-git/inspect", { body: JSON.stringify(body), method: "POST" });
  }

  createGitSkillReviewDrafts(body: CreateGitSkillReviewDraftsRequest): Promise<CreateGitSkillReviewDraftsResponse> {
    return this.request("/api/skills/import-git/review", { body: JSON.stringify(body), method: "POST" });
  }

  createSkillDialogueDraft(body: CreateSkillDialogueDraftRequest): Promise<SkillDraft> {
    return this.request("/api/skills/drafts/dialogue", { body: JSON.stringify(body), method: "POST" });
  }

  distillSessionSkill(sessionId: string, body: DistillSessionSkillRequest = {}): Promise<SkillDraft> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/skills/distill`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  getSkillDeletionImpact(skillId: string): Promise<SkillDeletionImpact> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}/deletion-impact`);
  }

  deleteSkill(skillId: string): Promise<{ deleted: string }> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}`, { method: "DELETE" });
  }

  readSkillResource(skillId: string, path: string): Promise<SkillResourceContent> {
    return this.request(`/api/skills/${encodeURIComponent(skillId)}/resources/${encodeURIComponent(path)}`);
  }
}
