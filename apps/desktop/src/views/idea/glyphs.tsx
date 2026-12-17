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

/** Shared icons for the Idea Tree surfaces, matching the desktop design handoff. */

export function IdeaTreeGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width={size}>
      <path d="M12 6v3m-3 5-3 3m9-3 3 3M6 10l3 1m6 0 3-1" />
      <circle cx="12" cy="3.5" r="2" />
      <circle cx="12" cy="12" r="2.2" />
      <circle cx="4" cy="9.5" r="1.8" />
      <circle cx="20" cy="9.5" r="1.8" />
      <circle cx="5" cy="19.5" r="1.8" />
      <circle cx="19" cy="19.5" r="1.8" />
    </svg>
  );
}

/** Ascending bar chart icon for "Maximize" score direction card. */
export function MaximizeBarsGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width={size}>
      <rect height="6" rx="1" width="3.5" x="4" y="14" />
      <rect height="10" rx="1" width="3.5" x="10.25" y="10" />
      <rect height="15" rx="1" width="3.5" x="16.5" y="5" />
    </svg>
  );
}

/** Descending bar chart icon for "Minimize" score direction card. */
export function MinimizeBarsGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width={size}>
      <rect height="15" rx="1" width="3.5" x="4" y="5" />
      <rect height="10" rx="1" width="3.5" x="10.25" y="10" />
      <rect height="6" rx="1" width="3.5" x="16.5" y="14" />
    </svg>
  );
}

/** Direction node badge icon (paper-plane / compass pointer). */
export function DirectionArrowGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <path d="M21 3 10 14" />
      <path d="m21 3-7 18-4-7-7-4 18-7Z" />
    </svg>
  );
}

/** Candidate node header icon (compact card / document). */
export function CandidateCardGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <rect height="16" rx="2.5" width="16" x="4" y="4" />
      <path d="M8 9h8M8 13h8M8 17h5" />
    </svg>
  );
}

/** Priority metric tile icon (shield with star). */
export function PriorityShieldGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
      <path d="m12 8.2 1.1 2.2 2.4.35-1.75 1.7.42 2.4L12 13.7l-2.17 1.15.42-2.4-1.75-1.7 2.4-.35L12 8.2Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Completed status check inside a filled soft circle. */
export function CheckCircleGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 24 24" width={size}>
      <circle cx="12" cy="12" fill="currentColor" fillOpacity="0.16" r="10" />
      <path d="m8 12.2 2.7 2.7 5.3-5.6" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
    </svg>
  );
}

/** Error / interrupted circle icon. */
export function AlertCircleGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} viewBox="0 0 24 24" width={size}>
      <circle cx="12" cy="12" fill="currentColor" r="10" />
      <path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6" stroke="#fff" strokeLinecap="round" strokeWidth="2" />
    </svg>
  );
}

/** Outlined alert exclamation circle for card failure row. */
export function InfoAlertGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width={size}>
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 8v4.5M12 16h.01" />
    </svg>
  );
}

/** Clock glyph for elapsed time. */
export function ClockGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </svg>
  );
}

/** 8-ray spinner glyph for active / processing status. */
export function SpinnerRaysGlyph({ size = 12 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 12 12" width={size}>
      <path d="M6 1.2v2.1M6 8.7v2.1M1.2 6h2.1M8.7 6h2.1M2.6 2.6l1.5 1.5M7.9 7.9l1.5 1.5M9.4 2.6 7.9 4.1M4.1 7.9 2.6 9.4" />
    </svg>
  );
}

/** Artifact section & file card icon. */
export function ArtifactFileGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </svg>
  );
}

/** Design stage section icon (branching nodes). */
export function DesignBranchGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <circle cx="6" cy="6" r="2.2" />
      <circle cx="18" cy="6" r="2.2" />
      <circle cx="6" cy="18" r="2.2" />
      <path d="M6 8.2v7.6M18 8.2c0 3.5-3 4.8-12 4.8" />
    </svg>
  );
}

/** Aggregate / summary stage section icon. */
export function AggregateMergeGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <circle cx="6" cy="18" r="2.2" />
      <circle cx="18" cy="18" r="2.2" />
      <circle cx="6" cy="6" r="2.2" />
      <path d="M6 8.2v7.6M6 12h8a4 4 0 0 1 4 3.8" />
    </svg>
  );
}

/** Insight stage section icon (lightbulb). */
export function InsightBulbGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.8 10.6c.7.6 1.2 1.4 1.3 2.4h5c.1-1 .6-1.8 1.3-2.4A6 6 0 0 0 12 3Z" />
    </svg>
  );
}

/** Chevron down / up for collapsible drawer sections. */
export function ChevronGlyph({ open, size = 14 }: { open: boolean; size?: number }) {
  return (
    <svg aria-hidden="true" className={`idea-chevron${open ? " is-open" : ""}`} fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/** Zoom in magnifier icon. */
export function ZoomInGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8M11 8v6M8 11h6" />
    </svg>
  );
}

/** Zoom out magnifier icon. */
export function ZoomOutGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8M8 11h6" />
    </svg>
  );
}

/** Fit-to-canvas focus frame icon. */
export function FitCanvasGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <path d="M4 9V6a2 2 0 0 1 2-2h3M20 9V6a2 2 0 0 0-2-2h-3M4 15v3a2 2 0 0 0 2 2h3M20 15v3a2 2 0 0 1-2 2h-3" />
      <circle cx="12" cy="12" r="2" />
    </svg>
  );
}
