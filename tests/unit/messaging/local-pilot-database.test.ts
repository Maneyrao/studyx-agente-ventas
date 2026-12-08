import {describe,it,expect} from 'vitest';
import {inspectPilotDatabaseEndpoint,isolatedDockerPostgres,pilotDatabaseIdentityMatches} from '../../../scripts/lib/local-pilot-database.mjs';
const url='postgresql://orchestrator_role:'+'a'.repeat(64)+'@127.0.0.1:55433/studyx_pilot_check';
describe('disposable database identity',()=>{
 it.each([url.replace('127.0.0.1','10.0.0.1'),url.replace('studyx_pilot_check','postgres'),url.replace('orchestrator_role','postgres'),url.replace('a'.repeat(64),'prod-secret')])('refuses an unproven endpoint %s',raw=>expect(inspectPilotDatabaseEndpoint(raw)).toBeNull());
 it('accepts Docker server addresses only with exact marker, synthetic role and isolated container',()=>{
  const endpoint=inspectPilotDatabaseEndpoint(url),marker='10000000-0000-4000-8000-000000000001';
  const identity={name:'studyx_pilot_check',role:'orchestrator_role',host:'172.18.0.2',marker,synthetic_credentials:true};
  expect(pilotDatabaseIdentityMatches(endpoint,identity,marker)).toBe(false);
  expect(pilotDatabaseIdentityMatches(endpoint,identity,marker,true)).toBe(true);
  expect(pilotDatabaseIdentityMatches(endpoint,{...identity,marker:'other'},marker,true)).toBe(false);
  const container={State:{Running:true},HostConfig:{PortBindings:{'5432/tcp':[{HostIp:'127.0.0.1',HostPort:'55433'}]}},NetworkSettings:{Networks:{internal:{}}}};
  expect(isolatedDockerPostgres(container,[{Name:'internal',Internal:true}],'55433')).toBe(true);
  expect(isolatedDockerPostgres(container,[{Name:'internal',Internal:false}],'55433')).toBe(false);
 });
});
