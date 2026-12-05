import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { RealBedrockInvoker } from '@/shared/bedrock.js';
import { CloudWatchLogFetcher } from '@/shared/logs.js';

function bedrockReturning(stopReason: string): RealBedrockInvoker {
  const client = {
    send: vi.fn().mockResolvedValue({
      stopReason,
      output: { message: { content: [{ text: '{"severity":"P3"' }] } },
      usage: { inputTokens: 1, outputTokens: 2 },
    }),
  };
  return new RealBedrockInvoker(client as unknown as BedrockRuntimeClient);
}

const params = { modelId: 'm', systemPrompt: 's', userPrompt: 'u' };

describe('RealBedrockInvoker', () => {
  it.each([
    'max_tokens',
    'model_context_window_exceeded',
    'guardrail_intervened',
    'content_filtered',
    'malformed_model_output',
  ])('throws when Bedrock stops with %s', async (reason) => {
    await expect(bedrockReturning(reason).invoke(params)).rejects.toThrow(reason);
  });

  it.each(['end_turn', 'stop_sequence'])(
    'returns the text when Bedrock stops with %s',
    async (reason) => {
      const out = await bedrockReturning(reason).invoke(params);
      expect(out.text).toBe('{"severity":"P3"');
      expect(out.tokensOutput).toBe(2);
    },
  );
});

function fetcher(start: unknown, ...polls: unknown[]): CloudWatchLogFetcher {
  const send = vi.fn().mockResolvedValueOnce(start);
  for (const p of polls) send.mockResolvedValueOnce(p);
  send.mockResolvedValue({ status: 'Running' });
  return new CloudWatchLogFetcher({ send } as unknown as CloudWatchLogsClient);
}

const query = { logGroupName: '/ecs/x', minutes: 5, limit: 10 };

describe('CloudWatchLogFetcher', () => {
  afterEach(() => vi.useRealTimers());

  async function fetch(f: CloudWatchLogFetcher, advanceMs = 600) {
    vi.useFakeTimers();
    const p = f.fetchRecent(query);
    await vi.advanceTimersByTimeAsync(advanceMs);
    return p;
  }

  it('returns the log lines of a completed query', async () => {
    const out = await fetch(
      fetcher(
        { queryId: 'q' },
        {
          status: 'Complete',
          results: [
            [
              { field: '@ptr', value: 'p1' },
              { field: '@timestamp', value: 't1' },
              { field: '@message', value: 'boom' },
            ],
          ],
        },
      ),
    );
    expect(out).toEqual([{ logId: 'p1', timestamp: 't1', message: 'boom' }]);
  });

  it('says there were no logs when the query completes empty', async () => {
    const out = await fetch(fetcher({ queryId: 'q' }, { status: 'Complete', results: [] }));
    expect(out).toEqual([
      { logId: '', timestamp: '', message: 'この期間に error と warn のログはありません' },
    ]);
  });

  it.each(['Failed', 'Cancelled'])('says the fetch failed when the query is %s', async (status) => {
    const out = await fetch(fetcher({ queryId: 'q' }, { status }));
    expect(out).toHaveLength(1);
    expect(out[0]?.logId).toBe('');
    expect(out[0]?.message).toContain(status);
  });

  it('says the fetch failed when the query cannot start', async () => {
    const out = await fetch(fetcher({}));
    expect(out[0]?.message).toContain('クエリを開始できません');
  });

  it('says the fetch failed when the query does not finish in 15 seconds', async () => {
    const out = await fetch(fetcher({ queryId: 'q' }), 16_000);
    expect(out[0]?.message).toContain('15 秒以内に終わりません');
  });
});
