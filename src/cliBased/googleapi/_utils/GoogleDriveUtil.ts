import { drive_v3 } from 'googleapis';
import moment from 'moment';
import { DD_MM_YYYY_HH_MMFORMAT } from '../../../utils/utils';
import * as path from "path";
import { createFolderIfNotExistsAsync } from '../../../utils/FileUtils';
import { FOLDER_MIME_TYPE, SHORTCUT_MIME_TYPE } from './constants';
import { extractGoogleDriveId } from '../../../mirror/GoogleDriveUtilsCommonCode';

export const folderPathContainsFolderInfix = (folderPath = "", folderInfix = ""): boolean => {
    const normalizedInfix = String(folderInfix || '').trim().toLowerCase();
    if (!normalizedInfix) return true;

    return String(folderPath || '')
        .split(/[\\/]+/)
        .some(folderName => folderName.toLowerCase().includes(normalizedInfix));
};

export async function createFileNameWithPathForExport(folderId: string,
    _umbrellaFolder: string,
    exportDestFolder: string,
    itemCount: number, includePdfPageCount = false) {
    const _csvDumpFolder = `${exportDestFolder}\\${_umbrellaFolder}`;
    await createFolderIfNotExistsAsync(_csvDumpFolder);
    const timeComponent = moment(new Date()).format(DD_MM_YYYY_HH_MMFORMAT) + "_HOURS"
    const fileNameWithPath = `${_csvDumpFolder}\\${_umbrellaFolder}-${itemCount}-Items-${includePdfPageCount?"with-pg-count-":""}${timeComponent}-${folderId}`;
    return fileNameWithPath;
}

export const getDriveFileDetails = async (folderId: string, drive: drive_v3.Drive) => {
    if (!folderId) return undefined;
    const res = await drive.files
        .get({ fileId: folderId })
        .catch((err) => console.log(err.errors));
    if (!res) return undefined;
    return res;
}

const SHORTCUT_MAX_DEPTH = 5;

/**
 * Follows a Google Drive shortcut chain (shortcutDetails.targetId) and returns
 * metadata for the final non-shortcut file/folder.
 * Returns the input file as-is if it is not a shortcut.
 * Returns null if the shortcut cannot be resolved.
 */
export const resolveGoogleDriveShortcut = async (
    file: drive_v3.Schema$File | any,
    drive: drive_v3.Drive
): Promise<drive_v3.Schema$File | null> => {
    let current: any = file;
    for (let depth = 0; depth < SHORTCUT_MAX_DEPTH; depth++) {
        if (!current?.id) return null;
        if (current.mimeType !== SHORTCUT_MIME_TYPE) return current;

        let targetId = current.shortcutDetails?.targetId;
        if (!targetId) {
            const det = await drive.files.get({
                fileId: current.id,
                fields: 'shortcutDetails(targetId,targetMimeType)',
                supportsAllDrives: true
            });
            targetId = det?.data?.shortcutDetails?.targetId;
        }
        if (!targetId) {
            console.log(`resolveGoogleDriveShortcut: no targetId for shortcut ${current.id}`);
            return null;
        }

        const meta = await drive.files.get({
            fileId: targetId,
            fields: 'id, name, mimeType, size, parents, webViewLink, thumbnailLink, createdTime, shortcutDetails(targetId,targetMimeType)',
            supportsAllDrives: true
        });
        current = meta?.data;
        if (!current) return null;
    }
    return current?.mimeType === SHORTCUT_MIME_TYPE ? null : current;
};

export const getFolderName = async (folderId: string, drive: drive_v3.Drive) => {
    const res = await getDriveFileDetails(folderId, drive)
        .catch((err) => console.log(err.errors));
    if (!res) return "";
    if (res.data?.mimeType === SHORTCUT_MIME_TYPE) {
        const resolved = await resolveGoogleDriveShortcut(res.data, drive);
        return resolved?.name || res.data.name || "";
    }
    const folderName = res.data.name;
    return folderName;
}
export const getWebContentLinkAndFileName = async (folderId: string, drive: drive_v3.Drive) => {
    const res = await getDriveFileDetails(folderId, drive)
        .catch((err) => console.log(err.errors));
    if (!res) return ["", ""];
    return [res.data.name, res.data.webViewLink];
}

export const getWebContentLink = async (folderId: string, drive: drive_v3.Drive) => {
    const res = await getDriveFileDetails(folderId, drive)
        .catch((err) => console.log(err.errors));
    if (!res) return "";
    const webContentLink = res.data.webContentLink; //webViewLink
    return webContentLink;
}


/**
 * 
 * @param folderId if you see ) as your fildername then the parent is not beign fetched correctly.
 * just share the drive to the account that uses this api in my case
 * ega***fou***@gmail.com
 * then the parent will be calculated accurately.
 * @param drive 
 * @returns 
 */
export async function getFolderPathRelativeToRootFolder(folderId: string, drive: drive_v3.Drive): Promise<string> {
    if (!folderId) throw new Error("getFolderPathRelativeToRootFolder: folderId is required");
    console.log(`getFolderPathRelativeToRootFolder: ${folderId}`)
    try {
        const response = await drive.files.get({
            fileId: folderId,
            fields: "name, parents",
        });

        const folder = response.data;
        const folderName = folder.name || "";
        console.log(`getFolderPathRelativeToRootFolder:folderName: ${folderName}`)
        if (folder.parents && folder.parents.length > 0) {
            // If the folder has a parent, recursively get its path
            const parentPath = await getFolderPathRelativeToRootFolder(folder.parents[0], drive);
            return path.join(parentPath, folderName);
        } else {
            // If the folder is the root folder, return its name
            return folderName;
        }

    } catch (error) {
        throw new Error(`getFolderPathRelativeToRootFolder:Error getting folder path: 
            is ${folderId} has View Privileges by your gmail account?
            ${error}`);
    }
}


export async function getGDriveLinkType(driveLinkOrFolderID: string, drive: drive_v3.Drive): Promise<'file' | 'folder' | 'unknown'> {
    const itemId = extractGoogleDriveId(driveLinkOrFolderID)
    if (!itemId) return 'unknown';
    try {
        const fileMetadata = await drive.files.get({
            fileId: itemId,
            fields: 'mimeType',
            supportsAllDrives: true
        });

        if (fileMetadata.data?.mimeType === FOLDER_MIME_TYPE) {
            return 'folder';
        } else if (fileMetadata.data?.mimeType) {
            return 'file';
        }
        return 'unknown';
    } catch (error) {
        console.error('Error checking link type:', error);
        return 'unknown';
    }
}