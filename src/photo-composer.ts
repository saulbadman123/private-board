import {api,ApiError} from './api.ts';
import type {PostResponse} from '../shared/contracts.ts';
import {photoDraftFor} from './drafts.ts';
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

export function mountPhoto({boardId,container,signal,posted,expired}:Options):()=>void{
  const draft=photoDraftFor(boardId);let active=true,choice=0,preparing=false,url='';
  container.innerHTML=`<div class="composer-heading"><div><h2>Add a photo.</h2><p>One picture, kept with the board.</p></div></div><form id="photo-form"><div class="photo-pick"><label for="photo-file">Choose a photo</label><input id="photo-file" type="file" accept="image/*"/><small>Large photos are shrunk to ${MAX_PHOTO_SIDE} pixels. Location details are removed.</small><img id="photo-preview" alt="Preview of the chosen photo" hidden/><button id="remove-photo" type="button" class="text-button" hidden>Remove photo</button><p id="photo-status" role="status"></p></div><div class="photo-fields"><div class="field"><label for="photo-title">Title <span>(optional)</span></label><input id="photo-title" maxlength="120"/></div><div class="field"><label for="photo-caption">Description <span>(optional)</span></label><textarea id="photo-caption" maxlength="280" rows="2" placeholder="A short description for readers who cannot see the photo"></textarea></div><div class="field"><label for="photo-tags">Tags <span>(optional)</span></label><input id="photo-tags" placeholder="trip, family"/><small>Up to five tags, separated by commas.</small></div></div><p id="photo-attempt" class="soft-notice" hidden>This photo is awaiting confirmation. Retry checks the same submission without changing or duplicating it.</p><p id="photo-error" class="form-error" role="alert" hidden></p><div class="post-row"><p>Posts are permanent.<br/><span>Check before posting.</span></p><button class="primary" type="submit" id="post-photo">Post photo ↗</button></div></form>`;
  const $=<T extends HTMLElement>(selector:string)=>container.querySelector<T>(selector)!;
  const form=$<HTMLFormElement>('#photo-form'),file=$<HTMLInputElement>('#photo-file'),preview=$<HTMLImageElement>('#photo-preview');
  const title=$<HTMLInputElement>('#photo-title'),caption=$<HTMLTextAreaElement>('#photo-caption'),tags=$<HTMLInputElement>('#photo-tags');
  const remove=$<HTMLButtonElement>('#remove-photo'),post=$<HTMLButtonElement>('#post-photo'),errorBox=$('#photo-error');
  title.value=draft.title;caption.value=draft.caption;tags.value=draft.tags;
  const alive=()=>active&&!signal.aborted;

  function show(){
    if(url)URL.revokeObjectURL(url);
    url=draft.blob?URL.createObjectURL(draft.blob):'';
    if(url)preview.src=url;else preview.removeAttribute('src');
  }
  function sync(){
    const locked=!!draft.attempt||draft.pending;
    for(const field of [title,caption,tags])field.readOnly=locked;
    file.disabled=remove.disabled=locked;
    preview.hidden=remove.hidden=!draft.blob;
    post.disabled=draft.pending||preparing||(!draft.blob&&!draft.attempt);
    post.textContent=draft.pending?'Posting…':draft.attempt?'Retry posting':'Post photo ↗';
    form.setAttribute('aria-busy',String(draft.pending||preparing));
    $('#photo-status').textContent=preparing?'Preparing photo…':'';
    $('#photo-attempt').hidden=!draft.attempt;
    errorBox.hidden=!draft.error;errorBox.textContent=draft.error;
  }
  for(const field of [title,caption,tags])field.addEventListener('input',()=>{draft.title=title.value;draft.caption=caption.value;draft.tags=tags.value;draft.error='';sync();});
  file.addEventListener('change',async()=>{
    const chosen=file.files?.[0];if(!chosen||draft.attempt)return;
    // Only the latest choice counts if an earlier, slower one finishes afterwards.
    const mine=++choice;preparing=true;draft.blob=null;draft.error='';show();sync();
    try{
      const blob=await shrink(chosen);
      if(!alive()||mine!==choice)return;
      draft.blob=blob;
    }catch(error){
      if(!alive()||mine!==choice)return;
      draft.error=error instanceof Error?error.message:UNSUPPORTED;
    }
    preparing=false;file.value='';show();sync();
  });
  remove.addEventListener('click',()=>{choice++;preparing=false;draft.blob=null;draft.error='';file.value='';show();sync();file.focus();});
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(draft.pending||preparing||(!draft.blob&&!draft.attempt))return;
    draft.pending=true;draft.error='';sync();
    try{
      // A retry always sends the frozen bytes and request ID of the first attempt.
      const attempt=draft.attempt??draft.begin(draft.blob!);
      const data=new FormData();data.set('kind','photo');data.set('requestId',attempt.requestId);data.set('title',attempt.title??'');data.set('caption',attempt.caption);data.set('tags',JSON.stringify(attempt.tags));data.set('image',attempt.blob,'photo.jpg');
      const result=await api<PostResponse>(`/api/boards/${boardId}/entries`,data,signal);
      if(!result?.entry||result.entry.kind!=='photo'||result.entry.board_id!==boardId||typeof result.entry.id!=='string')throw new ApiError('The saved photo could not be confirmed. Retry the same submission.',503,'UNCERTAIN_RESPONSE');
      draft.saved();if(!alive())return;
      title.value=caption.value=tags.value='';show();sync();posted(result);
    }catch(error){
      const definitive=error instanceof ApiError&&[400,409,413,415,422].includes(error.status);
      draft.failed(error instanceof DOMException&&error.name==='AbortError'?'Posting was interrupted. Retry to check the same photo.':error instanceof Error?error.message:'Posting failed. Please retry.',definitive);
      if(alive()&&error instanceof ApiError&&error.status===401)expired('Your access expired. Unlock to continue. Your photo is still here.');
    }finally{draft.pending=false;if(alive())sync();}
  });
  show();sync();
  return ()=>{active=false;if(url)URL.revokeObjectURL(url);};
}
