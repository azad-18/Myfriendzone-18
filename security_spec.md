# Security Specification — MyFriendZone Vault

## 1. Data Invariants
1. **Verified Authentication**: Every read and write operation requires an authenticated Firebase user with `request.auth.token.email_verified == true`.
2. **Friend Circle Whitelist Gate**: Only users whose lowercase email exists in `/allowed_users/{email}` (or the primary bootstrap owner `azad.01813k@gmail.com`) may read or write vault media metadata or favorites.
3. **Strict Key & Volumetric Boundaries**:
   - `allowed_users/{emailId}` must contain only `['email', 'name', 'added_by', 'created_at']`, where `email == emailId` and `created_at == request.time`.
   - `friend_requests/{emailId}` must contain only `['email', 'name', 'requested_by', 'created_at']`, where `email == emailId`, `requested_by == request.auth.token.email.lower()`, and `created_at == request.time`.
   - `media_files/{fileId}` must contain required `['title', 'drive_file_id', 'mime_type', 'size_bytes', 'uploader_email', 'uploader_name', 'visibility', 'shared_with', 'created_at']` and optional `['file_id', 'message_id']`, where `uploader_email == request.auth.token.email.lower()` and `created_at == request.time`.
   - `favorites/{favoriteId}` must contain only `['user_uid', 'user_email', 'file_id', 'created_at']`, where `user_uid == request.auth.uid`, `user_email == request.auth.token.email.lower()`, `created_at == request.time`, and `/media_files/$(incoming().file_id)` exists.
   - `user_profiles/{userId}` must contain required `['user_uid', 'user_email', 'display_name', 'avatar_url', 'created_at', 'updated_at']` and optional `['bio']`, where `userId == request.auth.uid`, `user_uid == userId`, `user_email == request.auth.token.email.lower()`, `display_name` is 1..100 chars, `avatar_url` is 0..90000 chars, and timestamps equal `request.time`.
4. **Visibility Enforcement**:
   - `media_files` documents with `visibility == 'group'` are readable by whitelisted members.
   - `media_files` documents with `visibility == 'personal'` are readable only if `resource.data.uploader_email == userEmail()` or `userEmail() in resource.data.shared_with` or Admin (`azad.01813k@gmail.com`).
   - `favorites` documents are readable and deletable only by the owner (`existing().user_email == userEmail()`).
   - `user_profiles` documents are readable by whitelisted crew members (`isWhitelisted()`) and writable only by the profile owner (`userId == request.auth.uid`) or bootstrap owner.
5. **Immutable Ownership & Admin Override**: On `media_files` update, `uploader_email`, `drive_file_id`, `mime_type`, `size_bytes`, and `created_at` cannot be mutated; only the original uploader or Admin (`azad.01813k@gmail.com`) can either update `['title', 'visibility', 'shared_with']` or perform a one-time backfill of `['file_id', 'message_id']` when `existing().message_id <= 1`. On `user_profiles` update, `user_uid`, `user_email`, and `created_at` are immutable.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unverified Email Spoof**: `{ auth: { email: 'azad.01813k@gmail.com', email_verified: false } }` attempting to read `/media_files`.
2. **Shadow Field Injection on `media_files`**: Adding `isAdmin: true` to a valid `media_files` creation payload.
3. **Uploader Identity Spoofing**: Creating a `media_files` document where `uploader_email` does not match `request.auth.token.email.lower()`.
4. **Client Timestamp Forgery**: Creating a `media_files` document with a backdated `created_at` timestamp instead of `request.time`.
5. **ID Poisoning Attack**: Creating `/media_files/{200_char_junk_id}` exceeding 128 characters or containing invalid characters.
6. **Title Buffer Overflow**: Updating `title` to a 5,000-character string (`size() > 200`).
7. **Unbounded `shared_with` Array Exhaustion**: Passing 200 emails in `shared_with` (`size() > 50`).
8. **Unauthorized Personal Media Read**: User `friend2@example.com` attempting to `get` a `personal` media file shared only with `['friend1@example.com']`.
9. **Unauthorized Media Mutation**: User `friend1@example.com` attempting to update `shared_with` on a file uploaded by `azad.01813k@gmail.com`.
10. **Immutable Field Tampering**: Uploader attempting to change `drive_file_id` or `uploader_email` during an update.
11. **Orphaned Favorite Creation**: Creating a `favorites` document pointing to a non-existent `file_id` in `/media_files`.
12. **Cross-User Favorite Deletion**: User `friend1@example.com` attempting to delete or list a `favorites` document belonging to `azad.01813k@gmail.com`.
