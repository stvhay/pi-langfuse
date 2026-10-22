import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

for (const selected of ['absolute', 'tilde', 'default']) {
  test(`config reads only the selected Pi agent directory (${selected})`, () => {
    const home = mkdtempSync(join(tmpdir(), 'langfuse-config-home-'));
    const agent = selected === 'default' ? join(home, '.pi/agent') : join(home, 'isolated-agent');
    const config = join(agent, 'pi-langfuse/config.json');
    mkdirSync(join(agent, 'pi-langfuse'), { recursive: true });
    writeFileSync(config, JSON.stringify({ publicKey: 'pk-selected', secretKey: 'sk-offline', host: 'http://selected.invalid' }));
    if (selected !== 'default') {
      mkdirSync(join(home, '.pi/agent/pi-langfuse'), { recursive: true });
      writeFileSync(join(home, '.pi/agent/pi-langfuse/config.json'), JSON.stringify({ publicKey: 'pk-wrong-home', secretKey: 'sk-offline', host: 'http://wrong-home.invalid' }));
    }
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH };
    if (selected !== 'default') env.PI_CODING_AGENT_DIR = selected === 'tilde' ? '~/isolated-agent' : agent;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { CONFIG_PATH } from './src/constants.ts';
      import { loadConfig } from './src/config.ts';
      assert.equal(CONFIG_PATH, ${JSON.stringify(config)});
      assert.equal(loadConfig()?.publicKey, 'pk-selected');
    `], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
  });
}
