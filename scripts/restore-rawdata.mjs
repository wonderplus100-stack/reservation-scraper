import "dotenv/config";
import { RAW_BACKUP_SHEET, RAW_DATA_SHEET, readSheetAsObjects, replaceRawRows } from "../lib/sheetsClient.mjs";

// RawData が空・極端に少ない時に、バックアップシート(RawData_backup。6時間ごとに自動保存)から戻す。
//   node scripts/restore-rawdata.mjs          (RawDataが50行未満の時だけ戻す)
//   node scripts/restore-rawdata.mjs --force  (行数にかかわらず戻す)
const sheetId = process.env.SHEET_ID;
const current = await readSheetAsObjects(sheetId, RAW_DATA_SHEET);
const backup = await readSheetAsObjects(sheetId, RAW_BACKUP_SHEET).catch(() => []);
console.log(`RawData: ${current.length}行 / バックアップ: ${backup.length}行`);
if (backup.length < 50) { console.log("バックアップが無い・少なすぎるため、戻せません。"); process.exit(1); }
if (current.length >= 50 && !process.argv.includes("--force")) { console.log("RawDataに十分な行があるため、戻しません(--force で戻せます)。"); process.exit(0); }
await replaceRawRows(sheetId, backup);
console.log(`バックアップから ${backup.length} 行を戻しました。次の取得で、最新の内容に更新されます。`);
