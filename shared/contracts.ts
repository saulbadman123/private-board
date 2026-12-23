export type NotePayload = { kind: 'note'; requestId: string; title: string | null; markdown: string; tags: string[]; replyTo?: string };
export type NoteEntry = { id: string; board_id: string; kind: 'note'; title: string | null; markdown: string; tags: string[]; created_at: string; reply_to?: string | null };
export type DrawingEntry = { id:string;board_id:string;kind:'drawing';title:string|null;drawing_caption:string|null;tags:string[];created_at:string;width:number;height:number;image_mime:'image/png'|'image/webp';image_bytes:number };
export type PhotoEntry=Omit<DrawingEntry,'kind'>&{kind:'photo'};
export type Entry=NoteEntry|DrawingEntry|PhotoEntry;
export type EntrySummary = {id:string;board_id:string;kind:'note'|'drawing'|'photo';title:string|null;tags:string[];created_at:string;excerpt:string;width?:number|null;height?:number|null;drawing_caption?:string|null;reply_to?:string|null};
// The other end of a reply: enough to name it and link to it.
export type Related = {id:string;kind:'note'|'drawing'|'photo';title:string|null;excerpt:string;created_at:string};
export type EntryPage = { entries: EntrySummary[]; pageCursor: string | null; nextCursor: string | null };
export type PostResponse = { entry: Entry; replayed: boolean };
export type DrawingAttempt={requestId:string;title:string|null;caption:string;tags:string[];blob:Blob};
