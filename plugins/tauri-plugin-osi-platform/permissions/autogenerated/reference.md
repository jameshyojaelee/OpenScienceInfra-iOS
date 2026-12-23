## Default Permission

Default studio-safe `plugin:osi-platform|*` permissions. Intentionally omits
`allow-set-strict-offline` so mounted studio sub-apps cannot downgrade Strict Offline Mode;
Hub-only privileges live in `osi-platform:hub`.

#### This default permission set includes the following:

- `allow-get-system-info`
- `allow-pick-files`
- `allow-pick-folder`
- `allow-save-or-share-file`
- `allow-vault-list`
- `allow-vault-read-bytes`
- `allow-vault-write-bytes`
- `allow-write-clipboard-multi-uti`
- `allow-capture-lab-image`
- `allow-video-export-probe`
- `allow-video-export-start`
- `allow-video-export-push-frame`
- `allow-video-export-finish`
- `allow-video-export-cancel`
- `allow-create-handoff`
- `allow-consume-handoff`
- `allow-list-handoffs`
- `allow-trigger-haptic`
- `allow-ensure-odr-pack`

## Permission Table

<table>
<tr>
<th>Identifier</th>
<th>Description</th>
</tr>


<tr>
<td>

`osi-platform:allow-capture-lab-image`

</td>
<td>

Enables the capture_lab_image command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-capture-lab-image`

</td>
<td>

Denies the capture_lab_image command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-consume-handoff`

</td>
<td>

Enables the consume_handoff command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-consume-handoff`

</td>
<td>

Denies the consume_handoff command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-create-handoff`

</td>
<td>

Enables the create_handoff command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-create-handoff`

</td>
<td>

Denies the create_handoff command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-ensure-odr-pack`

</td>
<td>

Enables the ensure_odr_pack command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-ensure-odr-pack`

</td>
<td>

Denies the ensure_odr_pack command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-get-system-info`

</td>
<td>

Enables the get_system_info command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-get-system-info`

</td>
<td>

Denies the get_system_info command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-list-handoffs`

</td>
<td>

Enables the list_handoffs command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-list-handoffs`

</td>
<td>

Denies the list_handoffs command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-pick-files`

</td>
<td>

Enables the pick_files command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-pick-files`

</td>
<td>

Denies the pick_files command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-pick-folder`

</td>
<td>

Enables the pick_folder command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-pick-folder`

</td>
<td>

Denies the pick_folder command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-save-or-share-file`

</td>
<td>

Enables the save_or_share_file command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-save-or-share-file`

</td>
<td>

Denies the save_or_share_file command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-set-strict-offline`

</td>
<td>

Enables the set_strict_offline command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-set-strict-offline`

</td>
<td>

Denies the set_strict_offline command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-trigger-haptic`

</td>
<td>

Enables the trigger_haptic command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-trigger-haptic`

</td>
<td>

Denies the trigger_haptic command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-vault-list`

</td>
<td>

Enables the vault_list command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-vault-list`

</td>
<td>

Denies the vault_list command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-vault-read-bytes`

</td>
<td>

Enables the vault_read_bytes command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-vault-read-bytes`

</td>
<td>

Denies the vault_read_bytes command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-vault-write-bytes`

</td>
<td>

Enables the vault_write_bytes command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-vault-write-bytes`

</td>
<td>

Denies the vault_write_bytes command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-video-export-cancel`

</td>
<td>

Enables the video_export_cancel command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-video-export-cancel`

</td>
<td>

Denies the video_export_cancel command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-video-export-finish`

</td>
<td>

Enables the video_export_finish command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-video-export-finish`

</td>
<td>

Denies the video_export_finish command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-video-export-probe`

</td>
<td>

Enables the video_export_probe command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-video-export-probe`

</td>
<td>

Denies the video_export_probe command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-video-export-push-frame`

</td>
<td>

Enables the video_export_push_frame command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-video-export-push-frame`

</td>
<td>

Denies the video_export_push_frame command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-video-export-start`

</td>
<td>

Enables the video_export_start command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-video-export-start`

</td>
<td>

Denies the video_export_start command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:allow-write-clipboard-multi-uti`

</td>
<td>

Enables the write_clipboard_multi_uti command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:deny-write-clipboard-multi-uti`

</td>
<td>

Denies the write_clipboard_multi_uti command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`osi-platform:hub`

</td>
<td>

Hub-shell-only `plugin:osi-platform|*` privileges (`allow-set-strict-offline`).
Never grant this permission set to studio sub-app capabilities.


</td>
</tr>
</table>
