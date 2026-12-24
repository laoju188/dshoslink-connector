import { build } from 'esbuild';
import { HELPER_018_ARCHIVE, HELPER_019_ARCHIVE, HELPER_0110_ARCHIVE, KNOWN_LEGACY_HELPERS } from '../src/connector-upgrade-legacy.ts';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { UPGRADE_HELPER_VERSION, UPGRADE_HOST_VERSIONS, UPGRADE_PROTOCOL_VERSION } from '../src/connector-upgrade-policy.ts';
import { SUPPORTED_DSH_VERSIONS } from '../src/connector-metadata.ts';
const connectorManifest=JSON.parse(readFileSync('package.json','utf8'));
if(connectorManifest.dshosUpgrade?.protocol!==UPGRADE_PROTOCOL_VERSION || JSON.stringify(connectorManifest.dshosUpgrade.hosts)!==JSON.stringify(SUPPORTED_DSH_VERSIONS)
  || UPGRADE_HOST_VERSIONS.some(host=>!SUPPORTED_DSH_VERSIONS.includes(host)))throw Error('Upgrade compatibility metadata differs from verified host metadata');
const dir = '.updater-build'; mkdirSync(dir, { recursive: true });
const peer = ['@deepseek-ai/cordis','@deepseek-ai/dsh-atomic-write','@deepseek-ai/dsh-app-boot'];
await build({ entryPoints:['updater/src/index.mjs'], outfile:`${dir}/index.js`, bundle:true, platform:'node', format:'esm', target:'node24', external:peer });
await build({ entryPoints:['updater/src/remote.mjs'], outfile:`${dir}/typert.js`, bundle:true, platform:'node', format:'esm', target:'node24' });
await build({ entryPoints:['updater/src/client.jsx'], outfile:`${dir}/client.js`, bundle:true, platform:'browser', format:'cjs', target:'es2022', jsx:'automatic', external:['react','react/jsx-runtime'],
  banner:{js:'window.__ModuleLoader__.load({id:"@dshos-link/connector-updater",factory:(require)=>{var module={exports:{}};var exports=module.exports;'},footer:{js:'return module.exports;}});'} });
const manifest = {name:'@dshos-link/connector-updater',version:UPGRADE_HELPER_VERSION,private:true,type:'module',main:'./index.js',exports:{'.':'./index.js','./client':'./client.js','./typert':'./typert.js','./package.json':'./package.json'},
  description:'Local DSHOS Link upgrade coordinator. Bundled with connector; not a cloud service.',
  dsh:{bundle:{patch:'./cordis.patch.yml'},client:{inject:['@deepseek-ai/dsh-api-gateway','@deepseek-ai/dsh-client-runtime'],platform:'web'}},
  peerDependencies:{'@deepseek-ai/cordis':'~4.0.5 || ~4.1.0 || 4.2.0-alpha.2 || 4.2.0 || 4.2.1','@deepseek-ai/dsh-atomic-write':UPGRADE_HOST_VERSIONS.join(' || '),'@deepseek-ai/dsh-app-boot':UPGRADE_HOST_VERSIONS.join(' || '),react:connectorManifest.peerDependencies.react},
  peerDependenciesMeta:Object.fromEntries([...peer,'react'].map(name=>[name,{optional:true}]))};
writeFileSync(`${dir}/package.json`, JSON.stringify(manifest, null, 2));
writeFileSync(`${dir}/cordis.patch.yml`, '- insert:\n    - id: dshos-link-connector-updater\n      name: "@dshos-link/connector-updater"\n');
for(const file of ['LICENSE','THIRD_PARTY_NOTICES.md'])writeFileSync(`${dir}/${file}`,readFileSync(file));
// Deterministic, regular-file-only ustar package. No package-manager scripts or network.
const chunks=[], installedFiles={};
for (const name of ['package.json','cordis.patch.yml','index.js','typert.js','client.js','LICENSE','THIRD_PARTY_NOTICES.md']) {
  const data=readFileSync(`${dir}/${name}`), header=Buffer.alloc(512);
  installedFiles[name]=createHash('sha256').update(data).digest('hex');
  header.write(`package/${name}`,0); header.write('0000644\0',100); header.write('0000000\0',108); header.write('0000000\0',116);
  header.write(data.length.toString(8).padStart(11,'0')+'\0',124); header.write('00000000000\0',136); header.fill(32,148,156); header.write('0',156); header.write('ustar\0',257); header.write('00',263);
  header.write(header.reduce((sum,n)=>sum+n,0).toString(8).padStart(6,'0')+'\0 ',148);
  chunks.push(header,data,Buffer.alloc((512-data.length%512)%512));
}
chunks.push(Buffer.alloc(1024)); const tgz=gzipSync(Buffer.concat(chunks));
mkdirSync('dist',{recursive:true}); writeFileSync('dist/updater.tgz',tgz);
const sourceFiles=['scripts/build-updater.mjs','src/connector-upgrade-preflight.ts','src/connector-upgrade-policy.ts','src/connector-upgrade-legacy.ts','src/connector-metadata.ts','package.json','updater/src/compatibility.mjs','updater/src/core.mjs','updater/src/archive.mjs','updater/src/index.mjs','updater/src/remote.mjs','updater/src/client.jsx','LICENSE','THIRD_PARTY_NOTICES.md'];
const sources=Object.fromEntries(sourceFiles.map(file=>[file,createHash('sha256').update(readFileSync(file)).digest('hex')]));
writeFileSync('dist/updater-payload.json',JSON.stringify({name:manifest.name,version:manifest.version,sha256:createHash('sha256').update(tgz).digest('hex'),
  installedFiles, previousArchives: {
    // Exact pre-release 0.1.9 archive shipped with the first RC3 test builds.
    // The Windows installer also matches every installed file before replacing it.
    '25c00d6c5b4a7f41ff9ed12194f000b3796769985c7294e61725df517b76c8d2': {
      "package.json": "10b6380bf3a12b2f229a04674802b93401c4a1f5cc75c4e51b25c8803ae4e390",
      "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
      "index.js": "5cbcdfe6a95d4bb960c514c3c3c100e1b43a630742bd12de2f296643733532b0",
      "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
      "client.js": "e579939bb3fb7715390e5dd1505893dcb11278880692f0457b8900ad759ba628",
      "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
      "THIRD_PARTY_NOTICES.md": "3db28f7f45305891e8d3ba51fe46b786e0f29ff4c76eb0d137edd071b4b84c6b"
    },
    [HELPER_0110_ARCHIVE]: KNOWN_LEGACY_HELPERS['0.1.10'][0],
    [HELPER_019_ARCHIVE]: KNOWN_LEGACY_HELPERS['0.1.9'][0],
    [HELPER_018_ARCHIVE]: KNOWN_LEGACY_HELPERS['0.1.8'][0],
    // Local rc.2 sync repair, before stale terminal status handling.
    '76e10b0f5b4504b3979d20ac35fde06c97c42b22dfbf16bb7d912df814cbb9c3': {
      "package.json": "d663a50d2473db0dcc4ea58b2237a1decd0472b7ca0217cf4e5c2dce5d0d68b0",
      "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
      "index.js": "6650447130d1bd80ca3c75de77b424223cb0f583c97038ce23a9eba300086860",
      "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
      "client.js": "e579939bb3fb7715390e5dd1505893dcb11278880692f0457b8900ad759ba628",
      "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
      "THIRD_PARTY_NOTICES.md": "aa21c04cbf8a332d168362cf794fd5b1dfe74c0a92f40a2dcb6925d22be4d3e0"
    },
    // Initial rc.2 candidate before explicit client service injection (all seven files required).
    '651db402bde13db5d12a94307c182bbb478a926b702d49d4490b3cb7ef0f9362': {
      "package.json": "d663a50d2473db0dcc4ea58b2237a1decd0472b7ca0217cf4e5c2dce5d0d68b0",
      "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
      "index.js": "6650447130d1bd80ca3c75de77b424223cb0f583c97038ce23a9eba300086860",
      "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
      "client.js": "7133e5556a9f396eb0b0df91300ad4847e94d94c2810350be4bb7144166dafe1",
      "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
      "THIRD_PARTY_NOTICES.md": "aa21c04cbf8a332d168362cf794fd5b1dfe74c0a92f40a2dcb6925d22be4d3e0"
    },
    // The rc.1 desktop candidate used the same helper version. Match the archive and every installed file.
    '23e10dad7e36d492b2c964285355d2490900ab0f8406a3ae60e4e3dcec31c05f': {
      "package.json": "9a4915d25b91300059b3e20f0dfeb134f6b239261b333d4c1a2b13fe8e0e1935",
      "cordis.patch.yml": "651e8bebac518a651547a025f3da5739c5ac641ebb64e5887aa8af1064648c7d",
      "index.js": "b7e3a20c3f78a009f0f758ca8ce709dd487234e4d35c1d292166bfb8de87fe28",
      "typert.js": "4daffc87b22087a2deb01811a93958963b9f6efdd8368f759231c7a45b2afca5",
      "client.js": "7133e5556a9f396eb0b0df91300ad4847e94d94c2810350be4bb7144166dafe1",
      "LICENSE": "fac3a4ef4aad6c839fc10a87af87b9e5ae2cac0a6b969f83dbb7203abc4788e4",
      "THIRD_PARTY_NOTICES.md": "e470fca84758c74d1bb9ba49802bca0236e50c1b5bc2924968a606d198d8e416"
    },
    '03c3c9c8c2e00ce655405cb8c25fcac20bb3f0af30e86e8b640901468d885080': KNOWN_LEGACY_HELPERS['0.1.7'][0],
    'e0d655b212be8d9538cf85641a854942ca8a7afde6b25c123052e6c5f5ee1b41': KNOWN_LEGACY_HELPERS['0.1.7'][1]
  }, sources}));
console.log(`Bundled updater ${manifest.version}, ${tgz.length} bytes`);
