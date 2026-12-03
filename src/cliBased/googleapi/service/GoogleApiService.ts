import * as path from 'path';
import { drive_v3 } from 'googleapis';
import { ExcelWriteResult, jsonDataToXslx, jsonDataToXslxFileRenamerV2 } from '../../excel/ExcelUtils';
import pLimit from 'p-limit';
import { PDFDocument } from 'pdf-lib';
import { sizeInfo } from '../../../mirror/FrontEndBackendCommonCode';
import { FOLDER_MIME_TYPE, PDF_MIME_TYPE, PDF_TYPE, SHORTCUT_MIME_TYPE, ZIP_MIME_TYPE, ZIP_TYPE } from '../_utils/constants';
import { GoogleApiData } from '../types';
import { createFileNameWithPathForExport, folderPathContainsFolderInfix, getFolderPathRelativeToRootFolder, resolveGoogleDriveShortcut } from '../_utils/GoogleDriveUtil';
import * as _ from 'lodash';
import { ellipsis } from '../../../mirror/utils';
import * as FileUtils from '../../../utils/FileUtils';
import * as FileConstUtils from '../../../utils/constants';
import { extractGoogleDriveId } from '../../../mirror/GoogleDriveUtilsCommonCode';
import { constructGoogleApiQuery } from '../Utils';
import { retryWithBackoff } from '../../../utils/RetryUtils';

export async function listFolderContentsAsArrayOfData(itemId: string,
    drive: drive_v3.Drive,
    umbrellaFolder: string = "",
    ignoreFolder = "",
    fileType = PDF_TYPE,
    rowCounterController = "",
    includePdfPageCount = false,
    folderInfix = "") {

    console.log(`listFolderContentsAsArrayOfData: umbrellaFolder: ${umbrellaFolder} ignoreFolder ${ignoreFolder}
        fileType: ${fileType} rowCounterController ${rowCounterController} includePdfPageCount ${includePdfPageCount} folderInfix ${folderInfix}`)
    // First check if the itemId is a folder or a file
    if (!itemId) {
        console.log('listFolderContentsAsArrayOfData: itemId is empty. Returning empty array.');
        return [];
    }
    const fileMetadata = await drive.files.get({
        fileId: itemId,
        fields: 'mimeType,name,shortcutDetails(targetId,targetMimeType)',
        supportsAllDrives: true
    });

    console.log(`fileMetadata ${JSON.stringify(fileMetadata)}`)
    const googleDriveFileData: Array<GoogleApiData> = [];
    let idFolderNameMap = new Map<string, string>();

    let effectiveItemId = itemId;
    let fileData: drive_v3.Schema$File | undefined = fileMetadata.data;
    if (fileData?.mimeType === SHORTCUT_MIME_TYPE) {
        const resolved = await resolveGoogleDriveShortcut(fileData, drive);
        if (resolved?.id) {
            console.log(`listFolderContentsAsArrayOfData: resolved shortcut ${itemId} to ${resolved.id} (${resolved.name})`);
            effectiveItemId = resolved.id;
            fileData = resolved;
        }
    }

    if (fileData?.mimeType === FOLDER_MIME_TYPE) {
        // Handle folder case
        const rootFolderName = fileData.name || "";
        const _umbrellaFolder = umbrellaFolder?.length > 0 ? umbrellaFolder : rootFolderName;

        console.log(`drive api folder metadata extraction process initiated: \
        Umbrella Folder (${_umbrellaFolder}) 
        Folder Id ${effectiveItemId} 
        rootFolderName ${rootFolderName}.\n`);

        await listFolderContents(effectiveItemId, drive, umbrellaFolder,
            googleDriveFileData, idFolderNameMap, rootFolderName,
            ignoreFolder, fileType, rowCounterController, folderInfix);
    } else {
        // Handle single file case
        const file = await drive.files.get({
            fileId: effectiveItemId,
            fields: 'id, name, mimeType, size, parents, webViewLink, thumbnailLink, createdTime',
            supportsAllDrives: true
        });

        if (file.data) {
            let folderPathForFilter: string | undefined;
            const parentId = file.data.parents?.[0] || '';
            if (String(folderInfix || '').trim() && parentId) {
                try {
                    folderPathForFilter = await getFolderPathRelativeToRootFolder(parentId, drive);
                } catch (err) {
                    console.log(`listFolderContentsAsArrayOfData: unable to resolve parent path for ${file.data.id}: ${err}`);
                }
            }
            addFileMetadataToArray(file.data, parentId, googleDriveFileData, idFolderNameMap, rowCounterController, folderInfix, folderPathForFilter);
        }
    }

    if (includePdfPageCount) {
        await populatePageCountsFromGDrive(googleDriveFileData, drive);
    }
    return googleDriveFileData
}

export async function fetchPdfPageCountFromGDrive(fileId: string, drive: drive_v3.Drive, label = ""): Promise<number> {
    return retryWithBackoff(async () => {
        const response = await drive.files.get({
            fileId,
            alt: 'media'
        }, { responseType: 'arraybuffer' });
        const pdfDoc = await PDFDocument.load(response.data as ArrayBuffer, { ignoreEncryption: true });
        return pdfDoc.getPageCount();
    }, { label: `pageCount(${label || fileId})` });
}

async function populatePageCountsFromGDrive(googleDriveFileData: GoogleApiData[], drive: drive_v3.Drive) {
    const limit = pLimit(3);
    const pdfFiles = googleDriveFileData.filter(dataRow => dataRow.googleDriveLink && dataRow.fileName.toLowerCase().endsWith('.pdf') && dataRow.fileId);
    const totalPdfs = pdfFiles.length;
    let processedCount = 0;

    await Promise.all(pdfFiles.map(dataRow => limit(async () => {
        try {
            processedCount++;
            console.log(`Fetching ${processedCount}/${totalPdfs} PDF page count from GDrive for ${dataRow.fileName}...`);
            dataRow.pageCount = await fetchPdfPageCountFromGDrive(dataRow.fileId, drive, dataRow.fileName);
            console.log(`Page count for ${dataRow.fileName} is ${dataRow.pageCount}`);
        } catch (err: any) {
            console.error(`Error fetching page count for ${dataRow.fileName}: ${err?.message || String(err)}`);
            dataRow.pageCount = '*';
        }
    })));
}

export async function listFolderContentsAndGenerateCSVAndExcel(_folderIdOrUrl: string,
    drive: drive_v3.Drive,
    exportDestFolder: string,
    umbrellaFolder: string = "",
    ignoreFolder = "",
    type = PDF_TYPE, rowCounterController = "", includePdfPageCount = false): Promise<ExcelWriteResult | null> {
    const gDriveFolderId = extractGoogleDriveId(_folderIdOrUrl)
    await FileUtils.createFolderIfNotExistsAsync(exportDestFolder);

    const googleDriveFileData: Array<GoogleApiData> = await listFolderContentsAsArrayOfData(gDriveFolderId,
        drive, umbrellaFolder, ignoreFolder, type, rowCounterController, includePdfPageCount)
    const fileNameWithPath = await createFileNameWithPathForExport(gDriveFolderId,
        umbrellaFolder, exportDestFolder, FileConstUtils.getRowCounter(rowCounterController)[1],includePdfPageCount);
    FileConstUtils.incrementRowCounter(rowCounterController);

    // Convert data to XLSX
    console.log(`googleDriveFileData ${googleDriveFileData.length} `);
    if (!_.isEmpty(googleDriveFileData)) {
        const excelName = `${fileNameWithPath}.xlsx`;
        const result = await jsonDataToXslx(googleDriveFileData, excelName);
        return result;
    }
    else {
        console.log("No Data retrieved. No File will be created");
        return {
            success: false,
            msg: `No Data retrieved.`,
            xlsxFileNameWithPath: ""
        }
    }
}

export async function listFolderContentsAndGenerateExcelV2ForPdfRenamer(_folderIdOrUrl: string,
    drive: drive_v3.Drive,
    exportDestFolder: string,
    umbrellaFolder: string = "",
    ignoreFolder = "",
    type = PDF_TYPE,
    rowCounterController = "",
    includePdfPageCount = false): Promise<ExcelWriteResult | null> {
    const folderId = extractGoogleDriveId(_folderIdOrUrl)
    await FileUtils.createFolderIfNotExistsAsync(exportDestFolder);

    const googleDriveFileData: Array<GoogleApiData> = await listFolderContentsAsArrayOfData(folderId,
        drive, umbrellaFolder, ignoreFolder, type, rowCounterController, includePdfPageCount)
    const fileNameWithPath = await createFileNameWithPathForExport(folderId, umbrellaFolder, exportDestFolder,
        FileConstUtils.getRowCounter(rowCounterController)[1],includePdfPageCount);
    FileConstUtils.incrementRowCounter(rowCounterController);
    // Convert data to XLSX
    console.log(`googleDriveFileData ${googleDriveFileData.length} `);
    if (!_.isEmpty(googleDriveFileData)) {
        const excelName = `${fileNameWithPath}.xlsx`;
        const result = await jsonDataToXslxFileRenamerV2(googleDriveFileData, excelName);
        return result
    }
    else {
        console.log("No Data retrieved. No File will be created");
        return {
            success: false,
            msg: `No Data retrieved.`,
            xlsxFileNameWithPath: ""
        }
    }
}

export async function listFolderContents(folderId: string,
    drive: drive_v3.Drive,
    umbrellaFolder: string,
    googleDriveFileData: GoogleApiData[],
    idFolderNameMap: Map<string, string>,
    rootFolderName: string,
    ignoreFolder = "",
    fileType = PDF_TYPE,
    rowCounterController = "",
    folderInfix = "") {

    if (!idFolderNameMap.has(folderId)) {
        const folderPath = await getFolderPathRelativeToRootFolder(folderId, drive)
        var index = folderPath.indexOf(rootFolderName);
        let _trimmed = folderPath.slice(index);
        if (index < 0) {
            // Folder is outside the scanned root tree (e.g. reached via a shortcut);
            // derive its path from the parent's already-known path + this folder's name
            const parentMeta = await drive.files.get({
                fileId: folderId,
                fields: 'name,parents',
                supportsAllDrives: true
            });
            const parentId = parentMeta?.data?.parents?.[0];
            const parentPath = parentId ? idFolderNameMap.get(parentId) : undefined;
            _trimmed = parentPath ? path.join(parentPath, parentMeta?.data?.name || '') : folderPath;
        }
        idFolderNameMap.set(folderId, _trimmed)
    }

    try {
        let files: drive_v3.Schema$File[] = [];
        let pageToken: string | undefined = undefined;

        const currentFolderPath = idFolderNameMap.get(folderId) || '';
        const includeFiles = !String(folderInfix || '').trim() ||
            folderPathContainsFolderInfix(currentFolderPath, folderInfix);
        const _query = constructGoogleApiQuery(folderId, ignoreFolder, fileType, includeFiles);
        let idx = 0
        console.log(`_query(${++idx}) ${_query}`)
        do {
            //: GaxiosResponse<drive_v3.Schema$FileList> 
            const response = await drive.files.list({
                q: _query,
                fields: 'nextPageToken, files(id, name, mimeType,size,parents,webViewLink,thumbnailLink,createdTime,shortcutDetails(targetId,targetMimeType))',
                pageSize: 1000, // Increase the page size to retrieve more files if necessary
                pageToken: pageToken,
                includeItemsFromAllDrives: true,
                supportsAllDrives: true
            });
            console.log(`resp: ${idx} ${JSON.stringify(response?.data?.files || "no files")}`)
            files = files.concat(response.data.files || []);
            pageToken = response.data.nextPageToken;
            console.log(`after nextPageToken: ${idx}`)
        } while (pageToken);


        console.log(`Reading folder: (${idFolderNameMap?.get(folderId)} containing items:(FILES+FOLDER Count): ${files?.length}`)
        if (files && files.length) {
            for (const file of files) {
                try {
                    if (file.mimeType === SHORTCUT_MIME_TYPE) {
                        await processShortcutItem(file, folderId, drive, umbrellaFolder,
                            googleDriveFileData, idFolderNameMap, rootFolderName,
                            ignoreFolder, fileType, rowCounterController, folderInfix);
                        continue;
                    }
                    addFileMetadataToArray(file, folderId, googleDriveFileData, idFolderNameMap, rowCounterController, folderInfix);
                    if (file.mimeType === FOLDER_MIME_TYPE) {
                        await listFolderContents(file?.id || '', drive,
                            umbrellaFolder,
                            googleDriveFileData,
                            idFolderNameMap,
                            rootFolderName,
                            ignoreFolder,
                            fileType,
                            rowCounterController,
                            folderInfix); // Recursively call the function for subfolders
                    }
                }
                catch (err) {
                    console.log(`Error reading file. ${file?.name}`, err);
                }
            }
        } else {
            console.log('No files found in the folder.');
        }
    } catch (error) {
        console.error('Error retrieving folder contents:', error);
        if (error.response) {
            console.error('Error details:', JSON.stringify(error, null, 2));
        }
    }
}

const shortcutTargetMatchesFileType = (target: drive_v3.Schema$File, fileType: string): boolean => {
    const pdfOnly = fileType === PDF_TYPE;
    const zipOnly = fileType === ZIP_TYPE;
    if (!pdfOnly && !zipOnly) return true;
    const mimeType = target.mimeType || '';
    const name = (target.name || '').toLowerCase();
    if (pdfOnly) return mimeType === PDF_MIME_TYPE;
    return mimeType === ZIP_MIME_TYPE || name.includes('.zip') || name.includes('.rar');
};

const processShortcutItem = async (
    shortcut: drive_v3.Schema$File,
    parentFolderId: string,
    drive: drive_v3.Drive,
    umbrellaFolder: string,
    googleDriveFileData: GoogleApiData[],
    idFolderNameMap: Map<string, string>,
    rootFolderName: string,
    ignoreFolder: string,
    fileType: string,
    rowCounterController: string,
    folderInfix = ""
) => {
    const target = await resolveGoogleDriveShortcut(shortcut, drive);
    if (!target?.id) {
        console.log(`processShortcutItem: could not resolve shortcut ${shortcut.name} (${shortcut.id})`);
        return;
    }
    console.log(`processShortcutItem: shortcut ${shortcut.name} resolved to ${target.name} (${target.id})`);

    if (target.mimeType === FOLDER_MIME_TYPE) {
        // Mount the target folder at the shortcut's location in the virtual tree
        const parentPath = idFolderNameMap.get(parentFolderId) || rootFolderName;
        const virtualPath = path.join(parentPath, shortcut.name || target.name || '');
        if (!idFolderNameMap.has(target.id)) {
            idFolderNameMap.set(target.id, virtualPath);
        }
        await listFolderContents(target.id, drive, umbrellaFolder,
            googleDriveFileData, idFolderNameMap, rootFolderName,
            ignoreFolder, fileType, rowCounterController, folderInfix);
        return;
    }

    if (!shortcutTargetMatchesFileType(target, fileType)) {
        console.log(`processShortcutItem: skipping ${target.name} - does not match fileType ${fileType}`);
        return;
    }

    addFileMetadataToArray(target, parentFolderId, googleDriveFileData, idFolderNameMap, rowCounterController, folderInfix);
};

export const addFileMetadataToArray = (file: drive_v3.Schema$File,
    folderId: string,
    googleDriveFileData: GoogleApiData[],
    idFolderNameMap: Map<string, string>,
    rowCounterController = "",
    folderInfix = "",
    folderPathForFilter?: string) => {

    const fileName = file.name || "";
    const filemimeType = file.mimeType || "";
    const fileSizeRaw = file.size || "0";
    const fileSize = parseInt(fileSizeRaw);
    const webViewLink = file.webViewLink || "/"
    const thumbnailLink = file.thumbnailLink || "/"
    const createdTime = file.createdTime || "/"
    const _parents = idFolderNameMap.get(folderId) || "/"
    const folderPath = folderPathForFilter ?? _parents;

    if (filemimeType !== FOLDER_MIME_TYPE && folderPathContainsFolderInfix(folderPath, folderInfix)) {
        googleDriveFileData.push({
            index: FileConstUtils.incrementColumnCounter(rowCounterController),
            fileName: fileName,
            googleDriveLink: webViewLink,
            sizeInfo: sizeInfo(fileSize),
            fileSizeRaw: fileSizeRaw,
            parents: _parents,
            createdTime: createdTime,
            thumbnailLink: thumbnailLink,
            fileId: file.id || undefined,
        });

        console.log(`${FileConstUtils.getRowCounter(rowCounterController)[0]}/${FileConstUtils.getRowCounter(rowCounterController)[1]}). ${ellipsis(fileName, 40)} `);
    }
}

export async function getGDriveLinkType(itemId: string, drive: drive_v3.Drive): Promise<'file' | 'folder' | 'unknown'> {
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