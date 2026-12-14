-- Skill for online matches (see 003_uwugames_matchmaking.sql). Run after 003.
-- Safe to run again.
--
-- A browser's skill is a percentile in [0, 1], 1 = best, or null when it has
-- no ranked history. Its strength is the mean of its best three scores among
-- the games it started (uwuchess_games.host_key = client_key): any game
-- against the computer, and network games on the host's side. A network
-- game's guest side is not tied to a client_key, so it cannot count. The
-- percentile is the share of all such browsers with a lower strength, ties
-- counting half.

create or replace function uwuchess_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with ranked as (
    select g.host_key, l.score,
           row_number() over (partition by g.host_key order by l.score desc) as rn
    from uwuchess_leaderboard l
    join uwuchess_games g on g.id = l.game_id
    where l.mode = 'computer' or l.side = g.first_side
  ),
  strength as (
    select host_key, avg(score)::float8 as s
    from ranked
    where rn <= 3
    group by host_key
  ),
  mine as (
    select s from strength where host_key = p_client_key
  )
  select ((count(*) filter (where t.s < m.s)) + 0.5 * (count(*) filter (where t.s = m.s)))::real
         / count(*)::real
  from strength t, mine m
  group by m.s;
$$;

revoke all on function uwuchess_match_skill(text) from public, anon, authenticated;
grant execute on function uwuchess_match_skill(text) to service_role;
