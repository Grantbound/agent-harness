import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Native Agent Trajectory Interchange Format (ATIF v1.6) writer for Harbor /
 * Hugging Face Harness Leaderboard compatibility (`trajectory: "atif"`).
 */
export interface AtifToolCall {
  tool_call_id: string;
  function_name: string;
  arguments: Record<string, unknown>;
}

export interface AtifObservationResult {
  source_call_id?: string;
  content: string;
}

export interface AtifMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_tokens?: number;
}

export interface AtifStep {
  step_id: number;
  timestamp: string;
  source: 'system' | 'user' | 'agent';
  model_name?: string;
  message?: string;
  reasoning_content?: string;
  tool_calls?: AtifToolCall[];
  observation?: { results: AtifObservationResult[] };
  metrics?: AtifMetrics;
}

export interface AtifTrajectory {
  schema_version: 'ATIF-v1.6';
  session_id: string;
  agent: {
    name: string;
    version: string;
    model_name?: string;
  };
  steps: AtifStep[];
  final_metrics: {
    total_prompt_tokens?: number;
    total_completion_tokens?: number;
    total_cached_tokens?: number;
    total_steps: number;
  };
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

export class AtifTrajectoryWriter {
  private readonly steps: AtifStep[] = [];
  private activeAgentStep: AtifStep | undefined;

  constructor(
    private readonly filePath: string,
    private readonly meta: { sessionId: string; version: string; modelName?: string },
  ) {}

  recordUser(message: string, timestamp = new Date().toISOString()): void {
    this.activeAgentStep = undefined;
    this.steps.push({
      step_id: this.steps.length + 1,
      timestamp,
      source: 'user',
      message,
    });
  }

  recordAgentTurn(turn: {
    text: string;
    reasoning?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number };
    timestamp?: string;
  }): void {
    const step: AtifStep = {
      step_id: this.steps.length + 1,
      timestamp: turn.timestamp ?? new Date().toISOString(),
      source: 'agent',
      ...(this.meta.modelName ? { model_name: this.meta.modelName } : {}),
      ...(turn.text ? { message: turn.text } : {}),
      ...(turn.reasoning ? { reasoning_content: turn.reasoning } : {}),
      ...(turn.toolCalls && turn.toolCalls.length > 0
        ? {
            tool_calls: turn.toolCalls.map(tc => ({
              tool_call_id: tc.id,
              function_name: tc.name,
              arguments: safeParseJsonObject(tc.arguments),
            })),
          }
        : {}),
      ...(turn.usage
        ? {
            metrics: {
              prompt_tokens: turn.usage.inputTokens,
              completion_tokens: turn.usage.outputTokens,
              ...(turn.usage.cachedTokens ? { cached_tokens: turn.usage.cachedTokens } : {}),
            },
          }
        : {}),
    };
    this.steps.push(step);
    this.activeAgentStep = step;
  }

  recordToolResult(callId: string, observation: string): void {
    if (!this.activeAgentStep) return;
    if (!this.activeAgentStep.observation) {
      this.activeAgentStep.observation = { results: [] };
    }
    this.activeAgentStep.observation.results.push({
      source_call_id: callId,
      content: observation,
    });
  }

  toJSON(): AtifTrajectory {
    let prompt = 0;
    let completion = 0;
    let cached = 0;
    for (const s of this.steps) {
      prompt += s.metrics?.prompt_tokens ?? 0;
      completion += s.metrics?.completion_tokens ?? 0;
      cached += s.metrics?.cached_tokens ?? 0;
    }
    return {
      schema_version: 'ATIF-v1.6',
      session_id: this.meta.sessionId,
      agent: {
        name: 'grantbound',
        version: this.meta.version,
        ...(this.meta.modelName ? { model_name: this.meta.modelName } : {}),
      },
      steps: this.steps,
      final_metrics: {
        ...(prompt > 0 ? { total_prompt_tokens: prompt } : {}),
        ...(completion > 0 ? { total_completion_tokens: completion } : {}),
        ...(cached > 0 ? { total_cached_tokens: cached } : {}),
        total_steps: this.steps.length,
      },
    };
  }

  async flush(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, `${JSON.stringify(this.toJSON(), null, 2)}\n`, 'utf8');
  }
}
