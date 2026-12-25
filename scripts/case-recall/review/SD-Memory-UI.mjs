// From apps/desktop run node --import tsx --input-type=module < SD-Memory-UI.mjs
import React from 'react';
import { CaseIndexStatus } from './src/views/CaseIndexStatus.tsx';
import { StubClient } from './tests/api-stub.ts';
import { act, create } from './tests/support/dom-renderer.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
for (const [off, semantic] of [[true, false], [true, true], [false, true]]) {
  test('term off=' + off + ', semantic error=' + semantic, async () => {
    const stub = new StubClient().reply({
      scopeId: 'project:p',
      counts: { pending: 0, building: 0, ready: off ? 0 : 1, failed: 0 },
      entries: [],
      configuredOff: off,
      unavailable: off ? 'case index disabled by configuration' : undefined,
      backends: [
        { name: 'keyword', enabled: true },
        { name: 'index', enabled: !off },
        { name: 'semantic', enabled: semantic, unavailable: semantic ? 'model offline' : undefined },
      ],
    });
    let view;
    try {
      await act(async () => {
        view = create(React.createElement(CaseIndexStatus, { sessionId: 's', client: stub.asClient() }));
      });
      await act(async () => { await Promise.resolve(); });
      if (!semantic) {
        await act(async () => { await new Promise(r => setTimeout(r, 4200)); });
        assert.equal(stub.calls.length, 1);
        assert.equal(view.toJSON(), null);
      } else {
        assert.ok(view.toJSON(), 'semantic channel is hidden');
        assert.ok(view.root.findAllByType('button').length > 0, 'missing retry for semantic failure');
      }
    } finally {
      if (view) await act(async () => { view.unmount(); });
    }
  });
}
