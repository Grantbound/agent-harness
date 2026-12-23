import React from 'react';
import { Box, Text } from 'ink';
import type { AuthorizedView, RendererAdapter } from '@grantbound/core';
import { isReadOnlyMode, type AgentGeneratedView, type ApprovalMode } from '@grantbound/harness-engine';

export interface InkAuthorizedViewTarget {
  compact?: boolean;
  mode?: ApprovalMode;
}

/**
 * Grantbound RendererAdapter for Ink (Terminal UI): renders an AuthorizedView
 * (authorized capabilities, resources, and agent-generated `view` resources)
 * as terminal components.
 */
export const inkAuthorizedViewRenderer: RendererAdapter<InkAuthorizedViewTarget> = {
  render(view: AuthorizedView, target: InkAuthorizedViewTarget) {
    const viewResources = view.resources.filter(r => r.type === 'view');
    const maxCaps = target.compact ? 10 : 24;
    const visibleCaps = view.capabilities.slice(0, maxCaps);
    const hiddenCapsCount = Math.max(0, view.capabilities.length - visibleCaps.length);
    const readOnly = target.mode ? isReadOnlyMode(target.mode) : false;

    return (
      <Box flexDirection="column" gap={1}>
        <Box justifyContent="space-between" gap={1}>
          <Text bold color="cyan">Grantbound AuthorizedView ({view.subjectId})</Text>
          <Text dimColor>policy={view.policyVersion}</Text>
        </Box>

        {target.mode && (
          <Box gap={1}>
            <Text dimColor>Mode:</Text>
            {readOnly ? (
              <Text bold backgroundColor="cyan" color="black">
                {' '}{target.mode.toUpperCase()} · READ-ONLY{' '}
              </Text>
            ) : (
              <Text bold color={target.mode === 'turbo' ? 'red' : target.mode === 'ask' ? 'yellow' : 'green'}>
                {target.mode}
              </Text>
            )}
          </Box>
        )}

        <Box flexDirection="column">
          <Text bold>Capabilities ({view.capabilities.length})</Text>
          {visibleCaps.map(cap => (
            <Box key={cap.id} gap={1}>
              <Text color={cap.risk === 'high' || cap.risk === 'critical' ? 'red' : cap.risk === 'medium' ? 'yellow' : 'green'}>
                • {cap.id}
              </Text>
              <Text dimColor>[{cap.risk}]</Text>
              {cap.obligations.length > 0 && (
                <Text color="magenta">({cap.obligations.map(o => o.type).join(',')})</Text>
              )}
            </Box>
          ))}
          {hiddenCapsCount > 0 && (
            <Text dimColor>  … +{hiddenCapsCount} more capabilities</Text>
          )}
        </Box>

        {viewResources.length > 0 && (
          <Box flexDirection="column">
            <Text bold color="blue">Agent Views ({viewResources.length})</Text>
            {viewResources.map(res => {
              const meta = (res.metadata ?? {}) as Partial<AgentGeneratedView>;
              return (
                <Box key={res.ref.id} flexDirection="column" borderStyle="round" borderColor="blue" paddingX={1}>
                  <Text bold>{meta.title ?? res.ref.id} ({meta.kind ?? 'view'})</Text>
                  {meta.description && <Text dimColor>{meta.description}</Text>}
                  {meta.data !== undefined && (
                    <Text>{JSON.stringify(meta.data, null, 2).slice(0, 300)}</Text>
                  )}
                </Box>
              );
            })}
          </Box>
        )}
      </Box>
    );
  },
};
