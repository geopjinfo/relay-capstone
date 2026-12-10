select "state", count(*) as "n" from "jobs" where "state" in ($1, $2, $3) group by "state"
