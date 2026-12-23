import {api,ApiError} from './api.ts';
import type {PostResponse} from '../shared/contracts.ts';
import {photoDraftFor,type PhotoDraft} from './drafts.ts';
import {MAX_IMAGE_BYTES,MAX_PHOTO_SIDE} from '../shared/drawing-limits.ts';

type Options={boardId:string;container:HTMLElement;signal:AbortSignal;posted:(result:PostResponse)=>void;expired:(message:string)=>void};
const UNSUPPORTED='This file type is not supported. Use JPEG, PNG or WebP.';

export function fitWithin(width:number,height:number,max:number):{width:number;height:number}{
  const scale=Math.min(1,max/Math.max(width,height));
  return {width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))};
}

// Upright, at most MAX_PHOTO_SIDE, over white, as JPEG (Safari cannot encode WebP). Redrawing also drops EXIF and GPS.
async function shrink(file:Blob):Promise<Blob>{
  let bitmap:ImageBitmap;
  try{bitmap=await createImageBitmap(file,{imageOrientation:'from-image'});}catch{throw new Error(UNSUPPORTED);}
  const canvas=document.createElement('canvas');
  try{
    const {width,height}=fitWithin(bitmap.width,bitmap.height,MAX_PHOTO_SIDE);
    canvas.width=width;canvas.height=height;
    const context=canvas.getContext('2d');
    if(!context)throw new Error('This browser could not prepare the photo.');
    context.fillStyle='#ffffff';context.fillRect(0,0,width,height);
    context.imageSmoothingQuality='high';context.drawImage(bitmap,0,0,width,height);
  }finally{bitmap.close();}
  const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/jpeg',0.85));
  if(!blob)throw new Error('This browser could not prepare the photo.');
  if(blob.size>MAX_IMAGE_BYTES)throw new Error('This photo is too large even after shrinking. Choose another one.');
  return blob;
}

// Only the first frame survives, so say so. ponytail: any GIF counts as moving; animated PNG is not detected.
async function isAnimated(file:Blob):Promise<boolean>{
  if(file.type==='image/gif')return true;
  const head=new Uint8Array(await file.slice(0,21).arrayBuffer());
  return String.fromCharCode(...head.subarray(12,16))==='VP8X'&&(head[20]&2)!==0;
}

async function prepare(draft:PhotoDraft,file:Blob){
  const mine=++draft.choice;draft.preparing=true;draft.error='';draft.changed?.();
  try{
    const blob=await shrink(file),still=await isAnimated(file);
    // Only the latest choice counts if an earlier, slower one finishes afterwards.
    if(mine!==draft.choice)return;
    draft.blob=blob;draft.still=still;
  }catch(error){
    if(mine!==draft.choice)return;
    draft.error=(error instanceof Error?error.message:UNSUPPORTED)+(draft.blob?' The earlier photo is still selected.':'');
  }
  draft.preparing=false;draft.changed?.();
}

export function mountPhoto({boardId,container,signal,posted,expired}:Options):()=>void{
  const draft=photoDraftFor(boardId);let active=true,url='',shown:Blob|null=null;
  container.innerHTML=`<div class="composer-heading"><div><h2>Add a photo.</h2><p>One picture, kept with the board.</p></div></div><form id="photo-form"><div class="photo-pick"><label for="photo-file">Choose a photo</label><input id="photo-file" type="file" accept="image/*"/><small>Large photos are shrunk to ${MAX_PHOTO_SIDE} pixels. Location details are removed. You can also drag a picture here or paste one.</small><img id="photo-preview" alt="Preview of the chosen photo" hidden/><small id="photo-still" hidden>Animations are not kept: this will be posted as a still picture.</small><button id="remove-photo" type="button" class="text-button" hidden>Remove photo</button><p id="photo-status" role="status"></p></div><div class="photo-fields"><div class="field"><label for="photo-title">Title <span>(optional)</span></label><input id="photo-title" maxlength="120"/></div><div class="field"><label for="photo-caption">Description <span>(optional)</span></label><textarea id="photo-caption" maxlength="280" rows="2" placeholder="A short description for readers who cannot see the photo"></textarea></div><div class="field"><label for="photo-tags">Tags <span>(optional)</span></label><input id="photo-tags" placeholder="trip, family"/><small>Up to five tags, separated by commas.</small></div></div><p id="photo-attempt" class="soft-notice" hidden>This photo is awaiting confirmation. Retry checks the same submission without changing or duplicating it.</p><p id="photo-error" class="form-error" role="alert" hidden></p><div class="post-row"><p>Posts are permanent.<br/><span>Check before posting.</span></p><button class="primary" type="submit" id="post-photo">Post photo ↗</button></div></form>`;
  const $=<T extends HTMLElement>(selector:string)=>container.querySelector<T>(selector)!;
  const form=$<HTMLFormElement>('#photo-form'),file=$<HTMLInputElement>('#photo-file'),preview=$<HTMLImageElement>('#photo-preview');
  const title=$<HTMLInputElement>('#photo-title'),caption=$<HTMLTextAreaElement>('#photo-caption'),tags=$<HTMLInputElement>('#photo-tags');
  const remove=$<HTMLButtonElement>('#remove-photo'),post=$<HTMLButtonElement>('#post-photo'),errorBox=$('#photo-error');
  title.value=draft.title;caption.value=draft.caption;tags.value=draft.tags;
  const alive=()=>active&&!signal.aborted;

  const isLocked=()=>!!draft.attempt||draft.pending;
  function show(){
    if(shown===draft.blob)return;
    shown=draft.blob;
    if(url)URL.revokeObjectURL(url);
    url=shown?URL.createObjectURL(shown):'';
    if(url)preview.src=url;else preview.removeAttribute('src');
  }
  function sync(){
    const locked=isLocked();show();
    for(const field of [title,caption,tags])field.readOnly=locked;
    file.disabled=remove.disabled=locked;
    preview.hidden=!draft.blob;remove.hidden=!draft.blob&&!draft.preparing;
    $('#photo-still').hidden=!(draft.blob&&draft.still);
    post.disabled=draft.pending||draft.preparing||(!draft.blob&&!draft.attempt);
    post.textContent=draft.pending?'Posting…':draft.attempt?'Retry posting':'Post photo ↗';
    form.setAttribute('aria-busy',String(draft.pending||draft.preparing));
    $('#photo-status').textContent=draft.preparing?'Preparing photo…':'';
    $('#photo-attempt').hidden=!draft.attempt;
    errorBox.hidden=!draft.error;errorBox.textContent=draft.error;
  }
  for(const field of [title,caption,tags])field.addEventListener('input',()=>{draft.title=title.value;draft.caption=caption.value;draft.tags=tags.value;draft.error='';sync();});
  const choose=(chosen?:Blob)=>{if(chosen&&!isLocked())void prepare(draft,chosen);};
  const isPicture=(item:File)=>item.type.startsWith('image/');
  file.addEventListener('change',()=>{choose(file.files?.[0]);file.value='';});
  const carriesFile=(event:DragEvent)=>!!event.dataTransfer&&[...event.dataTransfer.types].includes('Files');
  const over=(event:DragEvent)=>{if(carriesFile(event))event.preventDefault();};
  const drop=(event:DragEvent)=>{
    if(!carriesFile(event))return;
    event.preventDefault();
    const files=[...event.dataTransfer!.files];choose(files.find(isPicture)??files[0]);
  };
  // Pasted text is left to the fields; only a picture is taken, and only while this screen is showing.
  const paste=(event:ClipboardEvent)=>{
    const picture=[...event.clipboardData?.files??[]].find(isPicture);
    if(!picture||container.hidden)return;
    event.preventDefault();choose(picture);
  };
  container.addEventListener('dragover',over);container.addEventListener('drop',drop);document.addEventListener('paste',paste);
  remove.addEventListener('click',()=>{draft.choice++;draft.preparing=false;draft.blob=null;draft.still=false;draft.error='';file.value='';sync();file.focus();});
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(draft.pending||draft.preparing||(!draft.blob&&!draft.attempt))return;
    draft.pending=true;draft.error='';sync();
    try{
      // A retry always sends the frozen bytes and request ID of the first attempt.
      const attempt=draft.attempt??draft.begin(draft.blob!);
      const data=new FormData();data.set('kind','photo');data.set('requestId',attempt.requestId);data.set('title',attempt.title??'');data.set('caption',attempt.caption);data.set('tags',JSON.stringify(attempt.tags));data.set('image',attempt.blob,'photo.jpg');
      const result=await api<PostResponse>(`/api/boards/${boardId}/entries`,data,signal);
      if(!result?.entry||result.entry.kind!=='photo'||result.entry.board_id!==boardId||typeof result.entry.id!=='string')throw new ApiError('The saved photo could not be confirmed. Retry the same submission.',503,'UNCERTAIN_RESPONSE');
      draft.saved();if(!alive())return;
      title.value=caption.value=tags.value='';sync();posted(result);
    }catch(error){
      const definitive=error instanceof ApiError&&[400,409,413,415,422].includes(error.status);
      draft.failed(error instanceof DOMException&&error.name==='AbortError'?'Posting was interrupted. Retry to check the same photo.':error instanceof Error?error.message:'Posting failed. Please retry.',definitive);
      if(alive()&&error instanceof ApiError&&error.status===401)expired('Your access expired. Unlock to continue. Your photo is still here.');
    }finally{draft.pending=false;if(alive())sync();}
  });
  const changed=()=>{if(alive())sync();};
  draft.changed=changed;sync();
  return ()=>{
    active=false;if(draft.changed===changed)draft.changed=undefined;
    container.removeEventListener('dragover',over);container.removeEventListener('drop',drop);document.removeEventListener('paste',paste);
    if(url)URL.revokeObjectURL(url);
  };
}
