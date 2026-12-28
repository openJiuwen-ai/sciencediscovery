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

import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Project } from "../api/types.js";
import { commitsOnEnter } from "../app/ime-enter.js";
import { localContextPlatform } from "../app/local-context.js";
import { projectWithName } from "../app/project-name.js";
import { projectFolderBridge } from "../app/shell-bridge.js";
import { TEXT } from "../text.js";
import { useTopmostEscape } from "./use-dialog-escape.js";
import { useDialogFocusTrap } from "./use-dialog-focus-trap.js";
import { useRestoreFocus } from "./use-restore-focus.js";

interface Props {
  accept: string;
  onCancel: () => void;
  /** `externalRoot` is a folder the native dialog handed out. The server still
   *  validates it; this component only carries the choice. */
  onSubmit: (name: string, externalRoot?: string) => void;
  projects: Project[];
  /** Where the focus goes when the menu row that opened this is gone: the
   *  composer chip stays mounted while the dialog is open. */
  restoreFocus?: () => HTMLElement | null | undefined;
  title: string;
}

/**
 * 新建项目: a name, and optionally a local folder to use as the Project's
 * workspace.
 *
 * The folder is chosen through the shell's native dialog. In a plain browser
 * there is no shell bridge, so the row says so and the Project is created with
 * the managed workspace, exactly as before. Nothing is written until the
 * dialog is accepted, and the folder is never inspected here: validation
 * belongs to the server, which also decides the readable refusal.
 */
export function NewProjectDialog({ accept, onCancel, onSubmit, projects, restoreFocus, title }: Props) {
  const [name, setName] = useState("");
  const [externalRoot, setExternalRoot] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const bridge = projectFolderBridge();
  const platform = localContextPlatform();

  useTopmostEscape(onCancel);
  // The same two rules every modal follows: Escape closes it, the focus waits
  // inside while it is open, and closing hands the focus back to the control
  // that opened it (#1745, #1853). Project creation moved from PromptDialog to
  // this component when the optional local folder arrived; the focus rules
  // follow the dialog, not the older component.
  useRestoreFocus(restoreFocus);
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(panel);

  const submit = () => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    const clash = projectWithName(projects, trimmed);
    if (clash !== undefined) {
      setProblem(TEXT.sidebar.projectNameTaken(clash.name));
      return;
    }
    onSubmit(trimmed, externalRoot);
  };

  const pickFolder = async () => {
    if (!bridge) return;
    const picked = await bridge.pick();
    if (picked) setExternalRoot(picked.path);
  };

  const dialog = (
    <div className="modal-backdrop" onPointerDown={onCancel}>
      <div
        aria-labelledby="new-project-title"
        aria-modal="true"
        className="modal-panel modal-panel-narrow"
        onPointerDown={(event) => event.stopPropagation()}
        ref={panel}
        role="dialog"
        tabIndex={-1}
      >
        <header className="modal-header">
          <h2 id="new-project-title">{title}</h2>
          <button aria-label={TEXT.dialog.close} className="modal-close" onClick={onCancel} type="button">
            ×
          </button>
        </header>
        <div className="modal-body">
          <label className="form-field">
            <span>{TEXT.sidebar.projectName}</span>
            <input
              aria-invalid={problem !== undefined}
              autoFocus
              onChange={(event) => {
                setName(event.target.value);
                setProblem(undefined);
              }}
              onKeyDown={(event) => {
                if (commitsOnEnter(event)) submit();
              }}
              placeholder={TEXT.sidebar.projectName}
              type="text"
              value={name}
            />
            {problem === undefined ? null : (
              <small className="form-field-problem" role="alert">{problem}</small>
            )}
          </label>

          <div className="form-field">
            <span>{TEXT.projectFolders.localFolder}</span>
            <div className="project-folder-row">
              <span className={`project-folder-path${externalRoot === undefined ? " is-empty" : ""}`}>
                {externalRoot ?? TEXT.projectFolders.notChosen}
              </span>
              {bridge === undefined ? (
                <small className="form-field-problem" role="status">{TEXT.projectFolders.noShell}</small>
              ) : (
                <button className="secondary-button" onClick={() => void pickFolder()} type="button">
                  {externalRoot === undefined ? TEXT.projectFolders.choose : TEXT.projectFolders.change}
                </button>
              )}
            </div>
            {externalRoot === undefined || bridge === undefined ? null : (
              <button className="link-button" onClick={() => setExternalRoot(undefined)} type="button">
                {TEXT.projectFolders.useManaged}
              </button>
            )}
            <small className="form-field-hint">{TEXT.projectFolders.hint}</small>
            {platform === "win32" ? (
              <small className="form-field-hint">{TEXT.projectFolders.windowsUnsandboxed}</small>
            ) : null}
          </div>
        </div>
        <footer className="modal-footer">
          <button className="secondary-button" onClick={onCancel} type="button">
            {TEXT.menu.cancel}
          </button>
          <button className="primary-button" disabled={name.trim() === ""} onClick={submit} type="button">
            {accept}
          </button>
        </footer>
      </div>
    </div>
  );

  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
