import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const defaultCache=()=>path.join(process.env.LOCALAPPDATA??path.join(os.homedir(),'AppData','Local'),'OpenAI','Codex','bin');
function installedCli(){
 if(process.platform!=='win32')return null;
 const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],{encoding:'utf8',windowsHide:true,timeout:5000});
 const root=r.status===0?r.stdout.trim():'';
 return path.isAbsolute(root)?path.join(root,'app','resources','codex.exe'):null;
}

export function resolveNativeCli(hint,{cacheDir=defaultCache(),packageLookup=cacheDir===defaultCache()?installedCli:null}={}){
 const usable=file=>typeof file==='string'&&path.isAbsolute(file)&&fs.statSync(file,{throwIfNoEntry:false})?.isFile()&&!/Codex-DSH-Runtime(?:\.exe)?$/i.test(file);
 if(usable(hint))return hint;
 if(typeof hint!=='string'||path.basename(hint).toLowerCase()!=='codex.exe')throw Error('NATIVE_CLI_MISSING');
 const candidates=fs.existsSync(cacheDir)?fs.readdirSync(cacheDir,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>path.join(cacheDir,d.name,'codex.exe')).filter(usable):[];
 candidates.sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs||a.localeCompare(b));
 if(candidates.length)return candidates[0];
 const packaged=packageLookup?.();if(usable(packaged))return packaged;
 throw Error('NATIVE_CLI_MISSING');
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
 try{process.stdout.write(resolveNativeCli(process.argv[2])+'\n');}catch{process.stderr.write('NATIVE_CLI_MISSING\n');process.exitCode=1;}
}
