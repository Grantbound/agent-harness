import React from 'react';
import { render } from 'ink';
import { loadUserConfig, type ApprovalMode, type ThinkingLevel } from '@grantbound/harness-engine';
import { HarnessSessionController } from '@grantbound/harness-server';
import { TuiApp } from './App.js';

export {
  TuiApp,
  deriveApprovalScope,
  formatApprovalPreview,
  sanitizeTerminalText,
  type TuiAppProps,
} from './App.js';
export { inkAuthorizedViewRenderer } from './renderer.js';

export async function runHarnessTui(options: {
  workspaceDir: string;
  approvalMode?: ApprovalMode;
  osSandbox?: 'auto' | 'strict' | 'off';
  initialModelId?: string;
  initialThinkingLevel?: ThinkingLevel;
}): Promise<void> {
  const userCfg = await loadUserConfig().catch(() => ({} as { osSandbox?: 'auto' | 'strict' | 'off' }));
  const controller = await HarnessSessionController.create({
    workspaceDir: options.workspaceDir,
    approvalMode: options.approvalMode ?? 'ask',
    osSandbox: options.osSandbox ?? userCfg.osSandbox ?? 'auto',
  });
  const app = render(
    React.createElement(TuiApp, {
      controller,
      initialModelId: options.initialModelId,
      initialThinkingLevel: options.initialThinkingLevel,
    }),
  );
  await app.waitUntilExit();
  controller.close();
}
