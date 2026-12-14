// Only operator-configured project pairs. Never dispatch imported external text directly.
export async function importBacklog(items, route, signal) {
  const { source, destination, sourceProject, project } = route;
  const connections = items.connections();
  const from = connections.find(c=>c.id===source);
  const to = connections.find(c=>c.id===destination);
  if (!['internal','github','jira','todoist'].includes(from?.provider) || to?.provider!=='webui' || !sourceProject || !project) throw Error('Invalid project pair');
  const tasks = await from.adapter.list_tasks({project:sourceProject,completed:false,signal});
  const rows=tasks.filter(t=>!t.completed && t.project===sourceProject).map(t=>({
    url:from.provider==='internal'?`https://local.invalid/${encodeURIComponent(source)}/${encodeURIComponent(sourceProject)}/${encodeURIComponent(t.id)}`:t.url,
    title:t.title.slice(0,180), description:(t.description??'').slice(0,1200)
  }));
  let imported=0;
  for(let i=0;i<rows.length;i+=30){
    signal?.throwIfAborted();
    const {result}=await to.adapter.invoke_provider_action({project,action:'board.ingest',arguments:{items:rows.slice(i,i+30)},signal});
    imported+=result.imported;
  }
  return imported;
}
