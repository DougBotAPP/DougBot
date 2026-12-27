-- Pipe psql -X -qAt -f observed-tools.sql directly to bun observed-tools.ts.
-- Only a fixed issue keyword from messages. No other text, tool arguments, output, filenames, account details or secrets.
begin read only;
with recent as (
  select id, org_id, channel_id, thread_root_id, trigger_message_id, agent_id, reply_in_thread, status, created_at, updated_at, finished_at
  , (select lower(substring(m.body from '(?i)\m(issues?|tasks?|tarefas?)\M')) from messages m
       where m.org_id=r.org_id and m.id=r.trigger_message_id and m.deleted_at is null and m.author_type='person' limit 1) as topic
  from agent_runs r where status = 'done' order by created_at desc limit 500
), files as (
  select a.id, a.org_id, a.deleted_at, a.current_version, v.size, left(v.blob_key,1) as first_char
  from artifacts a join artifact_versions v on a.id=v.artifact_id and a.org_id=v.org_id and v.version=a.current_version
  where a.kind='file' order by a.created_at desc limit 200
)
select json_build_object(
 'threshold',(select json_build_object('bar',bar,'codeBar',code_bar) from jev_thresholds where kind='tool_groups'),
 'votes',(select json_agg(votes) from (
   select c.org_id,c.id as item_id,c.agent_id,m.id as message_id,m.channel_id,m.agent_run_id as run_id,
     dense_rank() over (order by v.user_id) as person,v.reaction,c.created_by_kind,m.deleted_at
   from message_reactions v join messages m on m.id=v.message_id and m.org_id=v.org_id
   join context_usage u on u.org_id=m.org_id and u.run_id=m.agent_run_id
   join context_items c on c.id=u.item_id and c.org_id=u.org_id
   where v.reaction in ('+1','-1') and m.deleted_at is null and c.agent_id=m.author_agent_id
     and v.user_id=c.created_by_id and c.created_by_kind='person'
   order by m.created_at desc limit 500) votes),
 'runs',(select json_agg(r) from recent r),
 'acks',(select json_agg(j) from (select id,org_id,run_id,kind,created_at,answers from jev_judgments
    where kind='quick_ack' and error is null and run_id in (select id from recent)) j),
 'sessions',(select json_agg(s) from (
  select id, org_id, channel_id, started_at, held_run_ids from conversation_sessions
  where channel_id in (select channel_id from recent)) s),
 'steps',(select json_agg(s) from (
  select org_id,run_id,seq,kind,jsonb_build_object('name', case when data->>'name' in
        ('list_issues','create_issue','update_issue','web_search','web_fetch','web_map','read_wiki_page','search_wiki','list_artifacts','read_artifact','say_now','pass','react','set_status','set_goal','find_tools')
        then data->>'name' else md5(data->>'name') end,'isError',data->'isError') as data
  from agent_run_steps where run_id in (select id from recent)
    and kind in ('tool_call','tool_result')
  order by run_id,seq) s),
 'files',(select json_agg(f) from files f),
 'pairs',(select json_agg(p.*) from (
   select dense_rank() over (order by j.created_at,j.id) as judgment, (a.value->>'p')::float as p,(j.truth->>a.key)::boolean as truth
   from jev_judgments j,jsonb_each(j.answers) a
   where j.kind='tool_groups' and j.truth ? a.key and a.value->>'t'='noul' and a.value ? 'p'
   and j.created_at >= now()-interval '30 days' order by j.created_at,j.id,a.key) p)
);
commit;
