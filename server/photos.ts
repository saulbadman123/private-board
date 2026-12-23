import {HttpError} from './errors.ts';
import {checksum,MAX_IMAGE_BYTES,optimizePhoto} from './images.ts';
import {prepareNote,NoteStoreError} from './notes.ts';
import {characterCount,MAX_CAPTION_CHARACTERS} from '../shared/note-limits.ts';
import type {PostResponse} from '../shared/contracts.ts';
import type {Store} from './types.ts';

export async function postPhoto(data:FormData,store:Store,boardId:string,tokenHash:string):Promise<PostResponse>{
  const image=data.get('image');
  if(!(image instanceof Blob)||image.size===0)throw new HttpError(400,'PHOTO','Include a photo to post.');
  if(image.size>MAX_IMAGE_BYTES)throw new HttpError(413,'IMAGE_SIZE','Keep photos within 3 MiB.');
  function text(name:string,fallback=''){const value=data.get(name)??fallback;if(typeof value!=='string'||value.length>8192)throw new HttpError(400,'PHOTO','The photo details are invalid.');return value;}
  let tags:unknown;try{tags=JSON.parse(text('tags','[]'));}catch{throw new HttpError(400,'PHOTO','The photo tags are invalid.');}
  const meta=prepareNote({kind:'note',requestId:text('requestId'),title:text('title'),tags,markdown:'photo'});
  const caption=text('caption').replace(/\r\n?/g,'\n').trim();
  if(characterCount(caption)>MAX_CAPTION_CHARACTERS||caption.includes('\u0000')||Buffer.from(caption).toString('utf8')!==caption)throw new HttpError(400,'PHOTO','Use a description of up to 280 characters.');
  const input=Buffer.from(await image.arrayBuffer());
  const hash=checksum(Buffer.from(JSON.stringify(['photo',meta.title,caption,meta.tags,checksum(input)])));
  const previous=await store.submission(boardId,meta.requestId);
  if(previous){if(previous.hash!==hash||previous.entry.kind!=='photo')throw new NoteStoreError('CONFLICT');return {entry:previous.entry,replayed:true};}
  const optimized=await optimizePhoto(input,image.type);
  const objectKey=`${boardId}/${meta.requestId}/${optimized.sha256}.${optimized.extension}`;
  await store.putDrawing(objectKey,optimized.bytes,optimized.mime);
  return store.postPhoto({boardId,tokenHash,requestId:meta.requestId,hash,title:meta.title,caption:caption||null,tags:meta.tags,objectKey,width:optimized.width,height:optimized.height,mime:optimized.mime,bytes:optimized.bytes.length,sha256:optimized.sha256});
}
