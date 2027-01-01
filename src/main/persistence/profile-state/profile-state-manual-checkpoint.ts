import { dirname } from 'node:path'
import { ProfileStateRecoveryCommandError } from '../../../shared/profile-state-recovery-command'
import { loadWindowsSecurity } from '../../../shared/windows-security-addon'
import { findPrivateDaclViolation } from '../../../shared/windows-secure-dacl'
import { profileHasPendingProjectMove } from '../../orca-profiles/profile-project-move-record'
import { assertProfileStateMaintenance, type ProfileStateMaintenance } from './profile-state-access'
import { writeProfileStateBackup } from './profile-state-backup-job'
import {
  createProfileStateDatabaseBackupId,
  profileStateDatabaseBackupPath,
  type ProfileStateDatabaseBackup
} from './profile-state-backup-path'
import { getProfileStateExports } from './profile-state-recovery-command'
import { stagePrivateProfileStateDatabase } from './profile-state-private-database'

export async function checkpointProfileState(
  userDataPath: string,
  maintenance: ProfileStateMaintenance,
  profileId?: string
): Promise<ProfileStateDatabaseBackup> {
  const profile = getProfileStateExports(userDataPath, profileId)
  assertProfileStateMaintenance(maintenance, {
    profileId: profile.profileId,
    dataFile: profile.dataFile,
    databasePath: profile.databaseFile
  })
  if (profileHasPendingProjectMove(profile.profileId, userDataPath)) {
    throw new ProfileStateRecoveryCommandError(
      'runtime_error',
      'Resolve the pending project move before taking a single-profile checkpoint.'
    )
  }

  assertPrivateWindowsProfileDirectory(dirname(profile.databaseFile))

  const staged = stagePrivateProfileStateDatabase(profile.databaseFile)
  if (!staged) {
    throw new ProfileStateRecoveryCommandError('runtime_error', 'No SQLite profile to checkpoint.')
  }

  try {
    const createdAtMs = Date.now()
    const id = createProfileStateDatabaseBackupId(createdAtMs)
    const path = profileStateDatabaseBackupPath(profile.databaseFile, id)
    await writeProfileStateBackup({
      requireCommittedState: true,
      databasePath: staged.path,
      profileId: profile.profileId,
      targetPath: path
    })
    return { id, path, createdAtMs }
  } finally {
    staged.remove()
  }
}

/** Refuse before copying recovery bytes into a directory whose privacy is unverified. */
function assertPrivateWindowsProfileDirectory(directory: string): void {
  if (process.platform !== 'win32') {
    return
  }
  const refusal = new ProfileStateRecoveryCommandError(
    'runtime_error',
    'Checkpoint requires a private Windows profile directory. Use a profile directory accessible only to this Windows account, SYSTEM and Administrators.'
  )
  const security = loadWindowsSecurity()
  if ('error' in security) {
    throw refusal
  }
  let dacl: ReturnType<typeof security.addon.getDaclAces>
  try {
    dacl = security.addon.getDaclAces(directory)
  } catch {
    throw refusal
  }
  if (findPrivateDaclViolation(dacl, security.userSid) !== null) {
    throw refusal
  }
}
