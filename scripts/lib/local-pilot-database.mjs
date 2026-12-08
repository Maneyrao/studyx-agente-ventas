/** Endpoint proof and server identity differ behind Docker port forwarding. Never accept a private endpoint. */
export function inspectPilotDatabaseEndpoint(raw) {
  try {
    const url=new URL(raw);
    if (!['postgres:','postgresql:'].includes(url.protocol) || url.hostname!=='127.0.0.1'
      || !['54322','55432','55433','55434','55435'].includes(url.port)
      || !/^\/studyx_pilot_[a-z_]+$/.test(url.pathname) || url.username!=='orchestrator_role'
      || !/^[a-f0-9]{64}$/i.test(decodeURIComponent(url.password))) return null;
    return {url:url.href,databaseName:url.pathname.slice(1)};
  } catch {return null;}
}
export function isolatedDockerPostgres(container,networks,port) {
  const bindings=container?.HostConfig?.PortBindings?.['5432/tcp'];
  const attached=Object.keys(container?.NetworkSettings?.Networks??{});
  return container?.State?.Running===true && Array.isArray(bindings) && bindings.length===1
    && bindings[0].HostIp==='127.0.0.1' && bindings[0].HostPort===port && attached.length===1
    && networks.some(n=>n.Name===attached[0] && n.Internal===true);
}
export function pilotDatabaseIdentityMatches(endpoint,identity,marker,dockerIsolated=false) {
  return !!endpoint && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(marker??'') && identity?.name===endpoint.databaseName
    && identity?.role==='orchestrator_role' && identity?.marker===marker && identity?.synthetic_credentials===true
    && (identity?.host==='127.0.0.1' || identity?.host==='::1' || dockerIsolated);
}
