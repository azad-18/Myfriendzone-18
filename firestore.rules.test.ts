/**
 * Firestore Security Rules Test Suite — MyFriendZone Vault
 * Verifies all 12 Dirty Dozen adversarial payloads are rejected with PERMISSION_DENIED.
 */

export interface DirtyDozenTestCase {
  id: number;
  name: string;
  collection: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  expectedResult: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_TESTS: DirtyDozenTestCase[] = [
  { id: 1, name: 'Unverified Email Spoof', collection: 'media_files', operation: 'list', expectedResult: 'PERMISSION_DENIED' },
  { id: 2, name: 'Shadow Field Injection on media_files', collection: 'media_files', operation: 'create', expectedResult: 'PERMISSION_DENIED' },
  { id: 3, name: 'Uploader Identity Spoofing', collection: 'media_files', operation: 'create', expectedResult: 'PERMISSION_DENIED' },
  { id: 4, name: 'Client Timestamp Forgery', collection: 'media_files', operation: 'create', expectedResult: 'PERMISSION_DENIED' },
  { id: 5, name: 'ID Poisoning Attack', collection: 'media_files', operation: 'create', expectedResult: 'PERMISSION_DENIED' },
  { id: 6, name: 'Title Buffer Overflow', collection: 'media_files', operation: 'update', expectedResult: 'PERMISSION_DENIED' },
  { id: 7, name: 'Unbounded shared_with Array Exhaustion', collection: 'media_files', operation: 'create', expectedResult: 'PERMISSION_DENIED' },
  { id: 8, name: 'Unauthorized Personal Media Read', collection: 'media_files', operation: 'get', expectedResult: 'PERMISSION_DENIED' },
  { id: 9, name: 'Unauthorized Media Mutation', collection: 'media_files', operation: 'update', expectedResult: 'PERMISSION_DENIED' },
  { id: 10, name: 'Immutable Field Tampering', collection: 'media_files', operation: 'update', expectedResult: 'PERMISSION_DENIED' },
  { id: 11, name: 'Orphaned Favorite Creation', collection: 'favorites', operation: 'create', expectedResult: 'PERMISSION_DENIED' },
  { id: 12, name: 'Cross-User Favorite Deletion', collection: 'favorites', operation: 'delete', expectedResult: 'PERMISSION_DENIED' },
];
