import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {fixture,write} from './support.mjs';
import {Client} from './rpc-client.mjs';
import {createPlan,prepare,activate,rollbackSetup} from '../installer/setup.mjs';
import {SetupTransaction} from '../installer/transaction.mjs';
import {readJson} from '../packages/dsh-plugin/src/state.mjs';
import {checkForUpdate,applyPendingUpdate,digest,SOURCE} from '../updater/update.mjs';
import {repository} from '../installer/setup.mjs';
import {assertLegacyStartupCompatible} from '../installer/startup.mjs';

const compiler=process.env.CSC_TEST_PATH??path.join(process.env.WINDIR??'','Microsoft.NET','Framework64','v4.0.30319','csc.exe');
const available=process.platform==='win32'&&process.env.CODEX_TEST_CLI&&fs.existsSync(compiler);
async function setupFixture(t){
  const f=fixture(t),profile=path.join(f.dir,'DSH profile'),runtime=path.join(f.dir,'runtime with spaces'),home=path.join(f.dir,'codex-home');
  const original='model="gpt-5.1"\nmodel_provider="no_inference"\n[model_providers.no_inference]\nname="Isolated setup test"\nbase_url="http://127.0.0.1:1/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n';
  write(path.join(profile,'package.json'),'\uFEFF{"private":true,"dependencies":{"keep":"1"}}');write(path.join(home,'config.toml'),original);
  const servers=[net.createServer(),net.createServer()];
  for(const server of servers)await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const [port,pluginPort]=servers.map(server=>server.address().port);
  for(const server of servers)await new Promise(resolve=>server.close(resolve));
  const plan=createPlan({profile,runtime,home,native:process.env.CODEX_TEST_CLI,compiler,port,pluginPort});
  return {...f,profile,runtime,home,original,plan};
}
test('prepared installation registers a real native plugin, boots its runtime and restores prior setup',{skip:!available},async t=>{
  const f=await setupFixture(t),profileFile=path.join(f.profile,'package.json'),before=fs.readFileSync(profileFile,'utf8');
  assert.equal((await prepare(f.plan)).state,'ready');
  const token=fs.readFileSync(readJson(f.plan.configFile).dshTokenFile,'utf8');assert.equal(token.length,64);
  const version=spawnSync(path.join(f.runtime,'Codex-DSH-Runtime.exe'),['--version'],{encoding:'utf8',windowsHide:true,timeout:10000});assert.equal(version.status,0,version.stderr);
  const environment={get:async()=>null,set:async()=>assert.fail('native activation must not replace the desktop launcher')};
  const result=await activate(f.runtime,{environment});assert.equal(result.state,'activated');assert.equal(result.startupChanged,false);
  await activate(f.runtime,{environment});
  assert.equal(SetupTransaction.load(f.runtime).data.environment,undefined);
  assert.match(fs.readFileSync(path.join(f.home,'config.toml'),'utf8'),/dsh-chat-sync@dsh-local-sync/);
  const launcher=path.join(f.runtime,'Codex-DSH-Runtime.exe');
  const client=new Client(launcher,['app-server','--analytics-default-enabled'],{CODEX_HOME:path.join(f.dir,'wrong-home'),DSH_BRIDGE_CONFIG:path.join(f.dir,'wrong-config.json'),DSH_SYNC_DISABLE_UPDATES:'1'});
  f.cleanups.push(()=>client.close());await client.initialize();
  assert.equal(readJson(path.join(f.runtime,'last-launch.json')).mode,'bridge');
  await assert.rejects(rollbackSetup(f.runtime,environment),/CODEX_BRIDGE_MUST_BE_STOPPED|正常退出/);
  assert.deepEqual(readJson(path.join(f.runtime,'marketplace/plugins/dsh-chat-sync/.mcp.json')).mcpServers,{});
  const spec={command:process.execPath,args:[path.join(f.runtime,'suite/packages/codex-bridge/src/server.mjs')],env:{DSH_SYNC_PROJECT:path.join(f.runtime,'suite'),DSH_SYNC_CONFIG:f.plan.configFile,DSH_SYNC_DATA:path.join(f.runtime,'data/mcp')}};
  const mcp=new Client(spec.command,spec.args,spec.env);f.cleanups.push(()=>mcp.close());
  await mcp.request('initialize',{protocolVersion:'2024-11-05'});
  const tools=await mcp.request('tools/list');assert(tools.tools.some(tool=>tool.name==='sync_status'));
  const snapshot=await mcp.request('tools/call',{name:'sync_status',arguments:{}});assert.equal(JSON.parse(snapshot.content[0].text).mode,'multi');
  assert.equal((await mcp.request('tools/call',{name:'sync_pause',arguments:{}})).isError,false);
  assert.equal(readJson(readJson(f.plan.configFile).pluginControlFile).enabled,false);
  await mcp.request('tools/call',{name:'sync_resume',arguments:{}});
  await mcp.close();await client.close();
  await rollbackSetup(f.runtime,environment);
  assert.equal(fs.readFileSync(profileFile,'utf8'),before);assert.equal(fs.readFileSync(path.join(f.home,'config.toml'),'utf8'),f.original);
  assert(fs.existsSync(f.plan.configFile));assert.equal(fs.readFileSync(readJson(f.plan.configFile).dshTokenFile,'utf8'),token);
  assert(!fs.existsSync(path.join(f.runtime,'Codex-DSH-Runtime.exe')));
});

test('legacy startup refuses a primary runtime or an inconclusive package check', () => {
  const result = (status, stdout) => ({platform: 'win32', run: () => ({status, stdout})});
  assert.throws(() => assertLegacyStartupCompatible(result(0, 'primary\r\n')), /Primary Runtime/);
  assert.throws(() => assertLegacyStartupCompatible(result(0, 'desktop\r\n')), /新版 Codex/);
  assert.throws(() => assertLegacyStartupCompatible(result(0, '')), /无法确认/);
  assert.throws(() => assertLegacyStartupCompatible(result(1, 'none')), /无法确认/);
  assert.doesNotThrow(() => assertLegacyStartupCompatible(result(0, 'none\r\n')));
});
test('a preparation failure restores an existing DSH profile and keeps unrelated data',{skip:!available},async t=>{
  const f=await setupFixture(t),file=path.join(f.profile,'package.json'),before=fs.readFileSync(file,'utf8');
  const marker=path.join(f.profile,'node_modules/dsh-codex-link/data/retained.txt');write(marker,'retained');
  const existing={bindings:[{threadId:'retained-thread',sessionId:'retained-session'}],nativeCli:f.plan.native,dshUrl:'http://127.0.0.1:'+f.plan.port,
    dshTokenFile:path.join(f.runtime,'data','original-token'),pluginControlFile:path.join(f.runtime,'data','custom-control.json')};
  write(f.plan.configFile,JSON.stringify(existing));write(existing.dshTokenFile,'retain-this-token');write(existing.pluginControlFile,'{"enabled":false}');
  await assert.rejects(prepare(f.plan,{failAfter:'files'}),/INJECTED_PREPARE_FAILURE/);
  assert.equal(fs.readFileSync(file,'utf8'),before);assert.equal(fs.readFileSync(marker,'utf8'),'retained');assert.deepEqual(readJson(f.plan.configFile),existing);
  assert.equal(fs.readFileSync(existing.dshTokenFile,'utf8'),'retain-this-token');assert.equal(readJson(existing.pluginControlFile).enabled,false);
});

test('downloaded update installs both real components and native plugin, retains data and rolls back to the prior version',{skip:!available},async t=>{
  const f=await setupFixture(t);await prepare(f.plan);await activate(f.runtime,{startup:false});
  const before=SetupTransaction.load(f.runtime).data;
  const chat=path.join(f.runtime,'data','keep-chat.json');write(chat,'retain chat and ledger bytes');
  const token=fs.readFileSync(readJson(f.plan.configFile).dshTokenFile,'utf8');
  const source=path.join(f.dir,'new-release'),version='999.0.0';fs.mkdirSync(source);
  const copy=(from,to)=>{if(fs.statSync(from).isDirectory()){fs.mkdirSync(to,{recursive:true});for(const name of fs.readdirSync(from))copy(path.join(from,name),path.join(to,name));}else write(to,fs.readFileSync(from));};
  for(const name of ['package.json','release.mjs','setup.mjs','installer','updater','packages'])copy(path.join(repository,name),path.join(source,name));
  const manifest=JSON.parse(fs.readFileSync(path.join(source,'package.json')));manifest.version=version;write(path.join(source,'package.json'),JSON.stringify(manifest));
  const bin=path.join(source,'artifacts/windows-x64/Codex-DSH-Runtime.exe');fs.mkdirSync(path.dirname(bin),{recursive:true});
  const code=path.join(source,'packages/codex-bridge/src/Runtime.cs');
  const built=spawnSync(compiler,['/nologo','/codepage:65001','/target:exe','/reference:System.Web.Extensions.dll','/out:'+bin,code],{encoding:'utf8',windowsHide:true});assert.equal(built.status,0,built.stdout+built.stderr);
  write(path.join(path.dirname(bin),'runtime-build.json'),JSON.stringify({suiteVersion:version,sha256:digest(fs.readFileSync(bin)),sourceSha256:digest(fs.readFileSync(code))}));
  const archive=path.join(f.dir,'new-release.zip'),tar=spawnSync('tar',['-a','-cf',archive,'-C',source,'.'],{encoding:'utf8',windowsHide:true});assert.equal(tar.status,0,tar.stderr);
  const bytes=fs.readFileSync(archive),name=`dsh-codex-native-sync-${version}-windows-x64.zip`,url=n=>`https://github.com/${SOURCE}/releases/download/v${version}/${n}`;
  const release={id:123,tag_name:'v'+version,prerelease:false,assets:[{name,size:bytes.length,digest:'sha256:'+digest(bytes),browser_download_url:url(name)},{name:'release-manifest.json',browser_download_url:url('release-manifest.json')}]};
  const fetcher=async u=>new Response(u.includes('/releases?')?JSON.stringify([release]):u.endsWith('release-manifest.json')?JSON.stringify({version,files:[{name,bytes:bytes.length,sha256:digest(bytes)}]}):bytes);
  await checkForUpdate(f.runtime,{fetcher});assert.equal((await applyPendingUpdate(f.runtime,{busy:()=>false})).state,'installed');
  assert.equal(SetupTransaction.load(f.runtime).data.plan.release.version,version);
  assert.equal(readJson(path.join(f.runtime,'marketplace/plugins/dsh-chat-sync/.codex-plugin/plugin.json')).version,version);
  assert.equal(readJson(path.join(f.plan.target,'link.config.json')).updateRuntime,f.runtime);
  assert.equal(fs.readFileSync(chat,'utf8'),'retain chat and ledger bytes');assert.equal(fs.readFileSync(readJson(f.plan.configFile).dshTokenFile,'utf8'),token);
  const client=new Client(f.plan.native,['app-server'],{CODEX_HOME:f.home});await client.initialize();const info=await client.request('plugin/read',{marketplacePath:path.join(f.runtime,'marketplace/.agents/plugins/marketplace.json'),pluginName:'dsh-chat-sync'});assert.equal(info.plugin.summary.enabled,true);await client.close();
  await rollbackSetup(f.runtime,{get:async()=>null,set:async()=>assert.fail('must not change startup')});
  assert.equal(SetupTransaction.load(f.runtime).data.id,before.id);assert.equal(fs.readFileSync(chat,'utf8'),'retain chat and ledger bytes');
});
