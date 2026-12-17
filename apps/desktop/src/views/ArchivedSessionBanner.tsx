// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { TEXT } from "../text.js";

/** The row an archived Session shows instead of a composer (#1686).
 *
 *  Two actions and no navigation: 恢复 puts the Session back in place, and the
 *  banner disappears because the adopted reply replaces the detail it was drawn
 *  from; 返回会话管理 reopens 设置 › 会话管理, the list the row came from, instead
 *  of making the reader walk back through the settings tree by hand.
 *
 *  `restoring` is the button's own guard. The request is one `POST` and a second
 *  press while it is in flight can only fail, so the button is disabled and says
 *  what it is doing rather than repeating the word. */
export function ArchivedSessionBanner({
  onBack,
  onRestore,
  restoring,
}: {
  onBack: () => void;
  onRestore: () => void;
  restoring: boolean;
}) {
  return (
    <div className="session-archived-banner">
      <span role="status">{TEXT.errors.archivedBanner}</span>
      <span className="session-archived-actions">
        <button className="secondary-button" onClick={onBack} type="button">
          {TEXT.errors.archivedBackToSessions}
        </button>
        <button className="primary-button" disabled={restoring} onClick={onRestore} type="button">
          {restoring ? TEXT.errors.archivedRestoring : TEXT.errors.archivedRestore}
        </button>
      </span>
    </div>
  );
}
