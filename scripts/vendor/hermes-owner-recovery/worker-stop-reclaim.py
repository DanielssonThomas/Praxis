# The stop owner keeps its exact claimed attempt reserved until it has proof
# of exit or a superseding native outcome. Other attempts use stock reclaim.
_owner_reclaim_blocked_without_stop = owner_reclaim_blocked


def owner_reclaim_blocked(conn, task_id, *, crash_sweep=False):
    from hermes_cli.praxis_owner_stop import stop_reservation_active
    return stop_reservation_active(conn, task_id) or _owner_reclaim_blocked_without_stop(
        conn, task_id, crash_sweep=crash_sweep)
