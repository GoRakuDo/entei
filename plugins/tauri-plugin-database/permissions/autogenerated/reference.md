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
</table>
