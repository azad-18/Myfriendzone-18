# Security Specification — MyFriendZone Vault

## 1. Data Invariants
1. **Verified Authentication**: Every read and write operation requires an authenticated Firebase user with `request.auth.token.email_verified == true`.
2. **Friend Circle Whitelist Gate**: Only users whose lowercase email exists in `/allowed_users/{email}` (or the primary bootstrap owner `azad.01813k@gmail.com`) may read or write vault media metadata or favorites.
3. **Strict Key & Volumetric Boundaries**:
   - `allowed_users/{emailId}` must contain only `['email', 'name', 'added_by', 'created_at']`, where `email == emailId` and `created_at == request.time`.
   - `media_files/{fileId}` must contain only `['title', 'drive_file_id', 'mime_type', 'size_bytes', 'uploader_email', 'uploader_name', 'visibility', 'shared_with', 'created_at']`, where `uploader_email == request.auth.token.email.lower()` and `created_at == request.time`.
   - `favorites/{favoriteId}` must contain only `['user_uid', 'user_email', 'file_id', 'created_at']`, where `user_uid == request.auth.uid`, `user_email == request.auth.token.email.lower()`, `created_at == request.time`, and `/media_files/$(incoming().file_id)` exists.
4. **Visibility Enforcement**:
   - `media_files` documents with `visibility == 'group'` are readable by whitelisted members.
   - `media_files` documents with `visibility == 'personal'` are readable only if `resource.data.uploader_email == userEmail()` or `userEmail() in resource.data.shared_with`.
   - `favorites` documents are readable and deletable only by the owner (`existing().user_email == userEmail()`).
5. **Immutable Ownership & Admin Override**: On `media_files` update, `uploader_email`, `drive_file_id`, and `created_at` cannot be mutated; only the original uploader or Admin (`azad.01813k@gmail.com`) can update `['title', 'visibility', 'shared_with']` or delete the document.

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
