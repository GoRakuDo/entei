## Default Permission

Default permissions for the database plugin: embedded SQLite persistence for timeline, watch history/sessions, mining archive, profile and KV settings.

#### This default permission set includes the following:

- `allow-db-get-timeline-posts`
- `allow-db-create-timeline-post`
- `allow-db-toggle-like-post`
- `allow-db-get-watch-history`
- `allow-db-upsert-watch-history`
- `allow-db-get-watch-sessions`
- `allow-db-save-watch-session`
- `allow-db-get-mining-archive`
- `allow-db-save-mining-card`
- `allow-db-get-profile`
- `allow-db-upsert-profile`
- `allow-db-kv-get`
- `allow-db-kv-set`
- `allow-db-get-freenet-profiles`
- `allow-db-upsert-freenet-profile`
- `allow-db-get-freenet-profile-avatars`
- `allow-db-record-timeline-view`
- `allow-db-list-timeline-views`
- `allow-db-record-reaction`
- `allow-db-list-reactions`
- `allow-db-upsert-wire-id-map`
- `allow-db-get-wire-id-map`
- `allow-db-outbox-enqueue`
- `allow-db-outbox-list`
- `allow-db-outbox-update-state`
- `allow-db-outbox-remove`
- `allow-db-outbox-cancel-by-target`
- `allow-db-delete-timeline-entry`
- `allow-db-mark-tombstone-published`
- `allow-db-rollback-tombstone`
- `allow-db-list-timeline-tombstones`
- `allow-db-upsert-timeline-like`
- `allow-db-list-timeline-likes`
- `allow-db-migrate-v1`

## Permission Table

<table>
<tr>
<th>Identifier</th>
<th>Description</th>
</tr>


<tr>
<td>

`database:allow-db-create-timeline-post`

</td>
<td>

Enables the db_create_timeline_post command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-create-timeline-post`

</td>
<td>

Denies the db_create_timeline_post command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-delete-timeline-entry`

</td>
<td>

Enables the db_delete_timeline_entry command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-delete-timeline-entry`

</td>
<td>

Denies the db_delete_timeline_entry command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-freenet-profile-avatars`

</td>
<td>

Enables the db_get_freenet_profile_avatars command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-freenet-profile-avatars`

</td>
<td>

Denies the db_get_freenet_profile_avatars command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-freenet-profiles`

</td>
<td>

Enables the db_get_freenet_profiles command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-freenet-profiles`

</td>
<td>

Denies the db_get_freenet_profiles command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-mining-archive`

</td>
<td>

Enables the db_get_mining_archive command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-mining-archive`

</td>
<td>

Denies the db_get_mining_archive command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-profile`

</td>
<td>

Enables the db_get_profile command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-profile`

</td>
<td>

Denies the db_get_profile command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-timeline-posts`

</td>
<td>

Enables the db_get_timeline_posts command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-timeline-posts`

</td>
<td>

Denies the db_get_timeline_posts command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-watch-history`

</td>
<td>

Enables the db_get_watch_history command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-watch-history`

</td>
<td>

Denies the db_get_watch_history command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-watch-sessions`

</td>
<td>

Enables the db_get_watch_sessions command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-watch-sessions`

</td>
<td>

Denies the db_get_watch_sessions command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-get-wire-id-map`

</td>
<td>

Enables the db_get_wire_id_map command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-get-wire-id-map`

</td>
<td>

Denies the db_get_wire_id_map command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-kv-get`

</td>
<td>

Enables the db_kv_get command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-kv-get`

</td>
<td>

Denies the db_kv_get command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-kv-set`

</td>
<td>

Enables the db_kv_set command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-kv-set`

</td>
<td>

Denies the db_kv_set command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-list-reactions`

</td>
<td>

Enables the db_list_reactions command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-list-reactions`

</td>
<td>

Denies the db_list_reactions command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-list-timeline-likes`

</td>
<td>

Enables the db_list_timeline_likes command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-list-timeline-likes`

</td>
<td>

Denies the db_list_timeline_likes command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-list-timeline-tombstones`

</td>
<td>

Enables the db_list_timeline_tombstones command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-list-timeline-tombstones`

</td>
<td>

Denies the db_list_timeline_tombstones command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-list-timeline-views`

</td>
<td>

Enables the db_list_timeline_views command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-list-timeline-views`

</td>
<td>

Denies the db_list_timeline_views command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-mark-tombstone-published`

</td>
<td>

Enables the db_mark_tombstone_published command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-mark-tombstone-published`

</td>
<td>

Denies the db_mark_tombstone_published command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-migrate-v1`

</td>
<td>

Enables the db_migrate_v1 command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-migrate-v1`

</td>
<td>

Denies the db_migrate_v1 command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-outbox-cancel-by-target`

</td>
<td>

Enables the db_outbox_cancel_by_target command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-outbox-cancel-by-target`

</td>
<td>

Denies the db_outbox_cancel_by_target command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-outbox-enqueue`

</td>
<td>

Enables the db_outbox_enqueue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-outbox-enqueue`

</td>
<td>

Denies the db_outbox_enqueue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-outbox-list`

</td>
<td>

Enables the db_outbox_list command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-outbox-list`

</td>
<td>

Denies the db_outbox_list command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-outbox-remove`

</td>
<td>

Enables the db_outbox_remove command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-outbox-remove`

</td>
<td>

Denies the db_outbox_remove command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-outbox-update-state`

</td>
<td>

Enables the db_outbox_update_state command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-outbox-update-state`

</td>
<td>

Denies the db_outbox_update_state command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-record-reaction`

</td>
<td>

Enables the db_record_reaction command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-record-reaction`

</td>
<td>

Denies the db_record_reaction command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-record-timeline-view`

</td>
<td>

Enables the db_record_timeline_view command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-record-timeline-view`

</td>
<td>

Denies the db_record_timeline_view command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-rollback-tombstone`

</td>
<td>

Enables the db_rollback_tombstone command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-rollback-tombstone`

</td>
<td>

Denies the db_rollback_tombstone command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-save-mining-card`

</td>
<td>

Enables the db_save_mining_card command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-save-mining-card`

</td>
<td>

Denies the db_save_mining_card command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-save-watch-session`

</td>
<td>

Enables the db_save_watch_session command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-save-watch-session`

</td>
<td>

Denies the db_save_watch_session command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-toggle-like-post`

</td>
<td>

Enables the db_toggle_like_post command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-toggle-like-post`

</td>
<td>

Denies the db_toggle_like_post command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-upsert-freenet-profile`

</td>
<td>

Enables the db_upsert_freenet_profile command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-upsert-freenet-profile`

</td>
<td>

Denies the db_upsert_freenet_profile command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-upsert-profile`

</td>
<td>

Enables the db_upsert_profile command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-upsert-profile`

</td>
<td>

Denies the db_upsert_profile command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-upsert-timeline-like`

</td>
<td>

Enables the db_upsert_timeline_like command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-upsert-timeline-like`

</td>
<td>

Denies the db_upsert_timeline_like command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-upsert-watch-history`

</td>
<td>

Enables the db_upsert_watch_history command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-upsert-watch-history`

</td>
<td>

Denies the db_upsert_watch_history command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:allow-db-upsert-wire-id-map`

</td>
<td>

Enables the db_upsert_wire_id_map command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`database:deny-db-upsert-wire-id-map`

</td>
<td>

Denies the db_upsert_wire_id_map command without any pre-configured scope.

</td>
</tr>
</table>
