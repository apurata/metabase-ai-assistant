/**
 * Apurata contracts for the SQL tools (DEV-1212).
 * The MCP client drops any response of a tool with an outputSchema that has no
 * structuredContent and no isError, so these tests check responses the way the client does.
 */
import { describe, expect, jest, test } from '@jest/globals';
import Ajv from 'ajv';
import { MetabaseClient } from '../../src/metabase/client.js';
import { SqlHandler } from '../../src/mcp/handlers/sql.js';
import { getJobStore } from '../../src/mcp/job-store.js';
import { TOOL_METADATA } from '../../src/mcp/tool-registry.js';

const ajv = new Ajv({ strict: false });

function expectClientAccepts(toolName, res) {
  if (res.isError) return;
  expect(res.structuredContent).toBeDefined();
  const validate = ajv.compile(TOOL_METADATA[toolName].outputSchema);
  expect(validate(res.structuredContent)).toBe(true);
}

function resultWithRows(count) {
  return {
    data: {
      cols: [{ name: 'channel', base_type: 'type/Text' }, { name: 'n', base_type: 'type/Integer' }],
      rows: Array.from({ length: count }, (_, i) => [`channel_${i}`, i]),
    },
  };
}

describe('Apurata Metabase client query errors', () => {
  // Metabase rejects a bad native query with HTTP 400 and the database message in the body;
  // axios's own message ("Request failed with status code 400") says nothing about the query.
  function clientRejectingWith400() {
    const client = new MetabaseClient({ url: 'https://metabase.example', apiKey: 'test' });
    client.ensureAuthenticated = jest.fn();
    const axiosError = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, data: { error: 'ERROR: column "no_existe" does not exist' } },
    });
    client.client = { post: jest.fn().mockRejectedValue(axiosError) };
    return client;
  }

  test('executeNativeQuery surfaces the database message', async () => {
    await expect(clientRejectingWith400().executeNativeQuery(12, 'SELECT no_existe FROM t'))
      .rejects.toThrow(/column "no_existe" does not exist/);
  });

  test('executeNativeQueryWithTimeout surfaces the database message', async () => {
    await expect(clientRejectingWith400().executeNativeQueryWithTimeout(12, 'SELECT no_existe FROM t', 1000))
      .rejects.toThrow(/column "no_existe" does not exist/);
  });
});

describe('Apurata sql_execute', () => {
  test('a query the database rejects returns isError with the database message', async () => {
    const client = {
      executeNativeQuery: jest.fn().mockRejectedValueOnce(
        new Error('function median(bigint) may only be used as a window function'),
      ),
    };
    const res = await new SqlHandler(client).handleExecuteSQL({ database_id: 12, sql: 'SELECT 1' });

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/may only be used as a window function/);
  });

  test('a 13-row result shows all 13 rows in the text', async () => {
    const client = { executeNativeQuery: jest.fn().mockResolvedValueOnce(resultWithRows(13)) };
    const res = await new SqlHandler(client).handleExecuteSQL({ database_id: 12, sql: 'SELECT 1' });

    expectClientAccepts('sql_execute', res);
    expect(res.content[0].text).toMatch(/channel_0 \| 0/);
    expect(res.content[0].text).toMatch(/channel_12 \| 12/);
    expect(res.content[0].text).not.toMatch(/more rows/);
  });

  test('more than 200 rows without full_results says the text was cut', async () => {
    const client = { executeNativeQuery: jest.fn().mockResolvedValueOnce(resultWithRows(250)) };
    const res = await new SqlHandler(client).handleExecuteSQL({ database_id: 12, sql: 'SELECT 1' });

    expectClientAccepts('sql_execute', res);
    expect(res.content[0].text).toMatch(/channel_199 \| 199/);
    expect(res.content[0].text).not.toMatch(/channel_200 \| 200/);
    expect(res.content[0].text).toMatch(/\+50 more rows/);
  });
});

describe('Apurata sql_status', () => {
  test('a complete job passes the output schema with submitted_at as ISO string', async () => {
    const store = getJobStore();
    const job = store.create(12, 'SELECT 1');
    store.markRunning(job.id);
    store.markComplete(job.id, resultWithRows(13), 13);

    const res = await new SqlHandler({}).handleSQLStatus({ job_id: job.id });

    expectClientAccepts('sql_status', res);
    expect(res.structuredContent.submitted_at).toBe(new Date(job.submitted_at).toISOString());
    expect(res.content[0].text).toMatch(/channel_12 \| 12/);
  });

  test('a failed job returns isError with the error', async () => {
    const store = getJobStore();
    const job = store.create(12, 'SELECT 1');
    store.markFailed(job.id, new Error('column "no_existe" does not exist'));

    const res = await new SqlHandler({}).handleSQLStatus({ job_id: job.id });

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/column "no_existe" does not exist/);
  });
});
