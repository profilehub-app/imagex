"""Progressive public source comments. Opaque cursors are memory-only/read-only.

One source continuation page is fetched on demand. Roots and reply threads own
independent chains; no fixed total-comment cutoff or eager whole-video scan.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass,field
import json
import logging
import secrets
import threading
import time
from urllib.parse import urljoin,urlsplit

import httpx
from fastapi import HTTPException

logger = logging.getLogger(__name__)

from .profile_hub_execution import https_url,ExecutionError
from .profile_hub_engagement import exact_source_count,youtube_reported_comment_total,_label_count

# Technical request/payload/cache budgets; reaching them is never completeness.
COMMENT_PAGE_SIZE=40
PAGE_TIMEOUT_SECONDS=30
PAGE_REQUEST_SECONDS=8
CURSOR_TTL_SECONDS=15*60
CURSOR_MEMORY_BYTES=64*1024*1024
_slots=asyncio.Semaphore(6)


@dataclass
class Context:
    url:str
    kind:str
    video_id:str=''
    config:dict=field(default_factory=dict)
    reported_total:int|None=None
    parents:dict=field(default_factory=dict)
    child_counts:dict=field(default_factory=dict)
    snapshot_complete:bool=False
    sort:str|None=None
    supported_sorts:list[str]=field(default_factory=list)


@dataclass
class Cursor:
    context:Context
    parent:str|None=None
    query:dict|None=None
    items:list|None=None
    mutations:list=field(default_factory=list)
    following:dict|None=None
    response:dict|None=None
    touched:float=field(default_factory=time.monotonic)
    lock:asyncio.Lock=field(default_factory=asyncio.Lock)


class CursorStore:
    def __init__(self):self.values=OrderedDict();self.replies={};self.bytes=0;self.sizes={}
    def _size(self,cursor):
        return len(json.dumps({'query':cursor.query,'items':cursor.items,'mutations':cursor.mutations,
            'following':cursor.following,'response':cursor.response},ensure_ascii=False).encode())
    def _remove(self,key):
        self.values.pop(key,None);self.bytes-=self.sizes.pop(key,0)
        self.replies={binding:token for binding,token in self.replies.items() if token!=key}
    def prune(self):
        now=time.monotonic()
        for key,value in list(self.values.items()):
            if now-value.touched>CURSOR_TTL_SECONDS and not value.lock.locked():self._remove(key)
        while self.bytes>CURSOR_MEMORY_BYTES:
            key=next((key for key,value in self.values.items() if not value.lock.locked()),None)
            if key is None:break
            self._remove(key)
    def put(self,cursor):
        self.prune();key=secrets.token_urlsafe(24)
        self.values[key]=cursor;size=self._size(cursor);self.sizes[key]=size;self.bytes+=size
        return key
    def get(self,key,url,parent):
        self.prune();cursor=self.values.get(key)
        if cursor is None:raise HTTPException(410,detail={'code':'comments_cursor_expired'})
        if cursor.context.url!=url or cursor.parent!=parent:raise HTTPException(422,detail={'code':'comments_cursor_context_changed'})
        cursor.touched=time.monotonic();self.values.move_to_end(key);return cursor
    def update(self,key):
        cursor=self.values.get(key)
        if cursor is None:return
        size=self._size(cursor);self.bytes+=size-self.sizes[key];self.sizes[key]=size;self.prune()


_store=CursorStore()


def _walk_key(node,key):
    if isinstance(node,dict):
        if key in node:yield node[key]
        for value in node.values():yield from _walk_key(value,key)
    elif isinstance(node,list):
        for value in node:yield from _walk_key(value,key)


def _continuation_items(response):
    result=[]
    for endpoint in response.get('onResponseReceivedEndpoints',[]):
        for key in ('reloadContinuationItemsCommand','appendContinuationItemsAction'):
            command=endpoint.get(key)
            if isinstance(command,dict) and isinstance(command.get('continuationItems'),list):result.extend(command['continuationItems'])
    return result


def _entry(record,parent,reply_count=None,source_url=None):
    identity=record.get('id');text=record.get('text')
    if not isinstance(identity,str) or not identity or not isinstance(text,str):return None
    avatar=record.get('author_thumbnail')
    try:avatar=https_url(avatar) if isinstance(avatar,str) and avatar else ''
    except ValueError:avatar=''
    likes=exact_source_count(record.get('like_count'))
    from .profile_hub_comment_sources import sanitize_comment_text,source_author_url,source_comment_reactions
    clean_text=sanitize_comment_text(text)
    clean_author=sanitize_comment_text(record.get('author'),preserve_newlines=False) if isinstance(record.get('author'),str) else ''
    clean_time=sanitize_comment_text(record.get('_time_text'),preserve_newlines=False) if isinstance(record.get('_time_text'),str) else ''
    entry={'id':identity,'parent':parent or 'root','author':clean_author,
        'author_url':source_author_url(record,source_url),
        'avatar':avatar,'text':clean_text,'time':clean_time,
        'likes':str(likes) if likes is not None else '','reactions':source_comment_reactions(record),
        'reply_count':reply_count,'reply_context_available':False,'replies':[]}
    if record.get('hidden'):
        entry['hidden']=True
    return entry


def _parse_youtube_items(context,parent,items,mutations,ie):
    entries=[];reply_chains=[];seen=set()
    for item in items:
        if not isinstance(item,dict):continue
        thread=item.get('commentThreadRenderer')
        owner=thread if isinstance(thread,dict) else item
        model=owner.get('commentViewModel',{})
        if isinstance(model,dict) and isinstance(model.get('commentViewModel'),dict):model=model['commentViewModel']
        keys={model.get(key) for key in ('commentKey','toolbarStateKey')} if isinstance(model,dict) else set()
        keys.discard(None)
        if keys:
            entities=[mutation for mutation in mutations if mutation.get('entityKey') in keys]
            record=ie._extract_comment(entities,parent)
            raw_like=next((mutation.get('payload',{}).get('commentEntityPayload',{}).get('toolbar',{}).get('likeCountA11y')
                for mutation in entities if mutation.get('payload',{}).get('commentEntityPayload',{}).get('properties',{}).get('commentId')==(record or {}).get('id')),None)
        else:
            old=owner.get('comment',{}).get('commentRenderer') or owner.get('commentRenderer') or {}
            record=ie._extract_comment_old(old,parent)
            raw_like=ie._get_text(old,'voteCount')
        if not record:continue
        # yt-dlp accepts compact estimates such as1.2K. A displayed exact count
        # must instead be backed by the source's full literal/A11y number.
        record={**record,'like_count':_label_count(raw_like),'reaction_kind':'like_dislike'}
        replies=owner.get('replies',{}).get('commentRepliesRenderer')
        count=exact_source_count(owner.get('replyCount'))
        if count is None and isinstance(model,dict):count=exact_source_count(model.get('replyCount'))
        if count is None and not keys:count=exact_source_count(old.get('replyCount'))
        # Missing a reply renderer/count is unknown, not a proven zero.
        entry=_entry(record,parent,count,context.url)
        if not entry or entry['id'] in seen:continue
        seen.add(entry['id']);entries.append(entry)
        if isinstance(replies,dict):
            inline=replies.get('subThreads') or replies.get('contents') or []
            query=ie._extract_continuation(replies) or ie._extract_continuation({'contents':inline})
            entry['reply_context_available']=bool(inline or query)
            if inline or query:
                reply_chains.append((entry['id'],Cursor(context,parent=entry['id'],query=query,
                    items=inline if inline else None,mutations=mutations,following=query if inline else None)))
        elif count==0:reply_chains.append((entry['id'],Cursor(context,parent=entry['id'],items=[])))
    return entries,reply_chains


def _youtube_bootstrap(video_id,html):
    import yt_dlp
    from yt_dlp.extractor.youtube import YoutubeIE
    from .profile_hub_engagement import youtube_confirmed_video_id
    with yt_dlp.YoutubeDL({'quiet':True,'no_warnings':True,'cachedir':False}) as downloader:
        ie=YoutubeIE(downloader)
        player=ie._search_json(ie._YT_INITIAL_PLAYER_RESPONSE_RE,html,video_id,'player',default={})
        initial=ie.extract_yt_initial_data(video_id,html,fatal=False) or {}
        actual_id,_=youtube_confirmed_video_id(player,initial)
        if actual_id!=video_id:raise ValueError('comments_context_changed')
        config=ie.extract_ytcfg(video_id,html)
        if not config:raise ValueError('comments_bootstrap_unavailable')
        section=next((value for value in _walk_key(initial.get('contents',{}),'itemSectionRenderer')
            if isinstance(value,dict) and value.get('sectionIdentifier')=='comment-item-section'),None)
        query=ie._extract_continuation(section) if section else None
        if not query:query=ie._build_api_continuation_query(ie._generate_comment_continuation(video_id))
        return config,query


async def _youtube_rpc(context,query,stopped):
    from .profile_hub_comments import _read_source
    from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
    from .profile_directory_transport import DEFAULT_TRANSPORT_HEADERS
    import yt_dlp
    from yt_dlp.extractor.youtube import YoutubeIE
    loop=asyncio.get_running_loop()
    async with httpx.AsyncClient(transport=PublicHTTPSHttpxTransport(),follow_redirects=False,timeout=PAGE_REQUEST_SECONDS,
            headers={**DEFAULT_TRANSPORT_HEADERS,'Accept-Encoding':'identity'}) as client:
        def parse():
            with yt_dlp.YoutubeDL({'quiet':True,'no_warnings':True,'cachedir':False,'extractor_retries':0}) as downloader:
                ie=YoutubeIE(downloader)
                def download_json(url,*args,**kwargs):
                    if stopped.is_set():raise RuntimeError('comments_cancelled')
                    from urllib.parse import urlencode
                    if kwargs.get('query'):url+=('&' if '?' in url else '?')+urlencode(kwargs['query'])
                    future=asyncio.run_coroutine_threadsafe(_read_source(client,url,data=kwargs.get('data'),headers=kwargs.get('headers')),loop)
                    try:return json.loads(future.result(timeout=PAGE_REQUEST_SECONDS+1))
                    except BaseException:future.cancel();raise
                ie._download_json=download_json
                return ie._extract_response(item_id=context.video_id,query=query,ytcfg=context.config,ep='next')
        return await asyncio.to_thread(parse)


async def _youtube_page(cursor):
    import yt_dlp
    from yt_dlp.extractor.youtube import YoutubeIE
    context=cursor.context;stopped=threading.Event();items=cursor.items;mutations=cursor.mutations;following=cursor.following
    try:
        if items is None:
            response=await _youtube_rpc(context,cursor.query,stopped)
            header=next(_walk_key(response,'commentsHeaderRenderer'),None)
            reported=youtube_reported_comment_total(response)
            if reported is not None:context.reported_total=reported
            if isinstance(header,dict) and cursor.parent is None:
                menu=header.get('sortMenu',{}).get('sortFilterSubMenuRenderer',{}).get('subMenuItems',[])
                if len(menu)>1:
                    context.supported_sorts=['popular','newest']
                    requested_sort=context.sort if context.sort in ('popular','newest') else 'popular'
                    context.sort=requested_sort
                    # Index 0 is Top/Popular (already returned by default); index 1 is Newest.
                    if requested_sort=='newest':
                        with yt_dlp.YoutubeDL({'quiet':True,'no_warnings':True,'cachedir':False}) as downloader:
                            ie=YoutubeIE(downloader);sort_item=menu[1]
                            query=ie._extract_continuation_ep_data(sort_item.get('serviceEndpoint') or {}) or ie._extract_continuation(sort_item)
                        if query:response=await _youtube_rpc(context,query,stopped)
                else:
                    context.supported_sorts=[]
                    context.sort=None
            items=_continuation_items(response)
            mutations=response.get('frameworkUpdates',{}).get('entityBatchUpdate',{}).get('mutations',[])
            with yt_dlp.YoutubeDL({'quiet':True,'no_warnings':True,'cachedir':False}) as downloader:
                following=YoutubeIE(downloader)._extract_continuation({'contents':items})
        if not isinstance(items,list):raise ValueError('comments_page_not_confirmed')
        chunk=items[:COMMENT_PAGE_SIZE];remaining=items[COMMENT_PAGE_SIZE:]
        with yt_dlp.YoutubeDL({'quiet':True,'no_warnings':True,'cachedir':False}) as downloader:
            entries,replies=_parse_youtube_items(context,cursor.parent,chunk,mutations,YoutubeIE(downloader))
        for identity,reply_cursor in replies:
            token=_store.put(reply_cursor);_store.replies[(context.url,identity)]=token
        next_cursor=None
        if remaining:next_cursor=_store.put(Cursor(context,parent=cursor.parent,items=remaining,mutations=mutations,following=following))
        elif following:next_cursor=_store.put(Cursor(context,parent=cursor.parent,query=following))
        if not entries and not next_cursor and cursor.items is None and context.reported_total!=0:
            # Missing renderer/disabled state cannot be reported as confirmed
            # empty. Replies also need positive API structure, not HTTP200.
            raise ValueError('comments_page_not_confirmed')
        return {'status':'ready','source_url':context.url,'entries':entries,'reported_total':context.reported_total if cursor.parent is None else None,
            'complete':next_cursor is None,'next_cursor':next_cursor,
            'sort':context.sort if cursor.parent is None else None,
            'supported_sorts':list(context.supported_sorts) if cursor.parent is None else []}
    finally:stopped.set()


def _html_page(cursor):
    context=cursor.context;items=cursor.items or [];chunk=items[:COMMENT_PAGE_SIZE];remaining=items[COMMENT_PAGE_SIZE:]
    entries=[]
    for record in chunk:
        reply_token=_store.replies.get((context.url,record['id']))
        reply_cursor=_store.values.get(reply_token)
        available=reply_cursor is not None and reply_cursor.context is context and bool(reply_cursor.items or reply_cursor.query)
        child_count=context.child_counts.get(record['id'],0)
        entry=_entry(record,cursor.parent,child_count if context.snapshot_complete else None,context.url)
        if not entry:raise ValueError('comments_markup_unrecognized')
        entry['reply_context_available']=available
        entries.append(entry)
        if context.snapshot_complete and child_count==0:
            token=_store.put(Cursor(context,parent=entry['id'],items=[]));_store.replies[(context.url,entry['id'])]=token
    if remaining:token=_store.put(Cursor(context,parent=cursor.parent,items=remaining,following=cursor.following))
    elif cursor.following and cursor.parent is None:token=_store.put(Cursor(context,query=cursor.following))
    else:token=None
    return {'status':'ready','source_url':context.url,'entries':entries,'reported_total':context.reported_total if cursor.parent is None else None,
        'complete':context.snapshot_complete and token is None,'next_cursor':token,
        'sort':context.sort if cursor.parent is None else None,
        'supported_sorts':list(context.supported_sorts) if cursor.parent is None else []}


def _remember_html_rows(context,records):
    """Keep identities/lineage, not the text of every old root page.

    Actual reply text is owned by the bounded cursor store. Forward root paging
    must not retain an unbounded second copy of all already delivered comments.
    """
    children={}
    for row in records:
        identity=row['id'];parent=row.get('parent') or 'root'
        previous=context.parents.get(identity)
        if previous is not None and previous!=parent:raise ValueError('comments_parent_changed')
        if previous is None:
            context.parents[identity]=parent
            if parent!='root':context.child_counts[parent]=context.child_counts.get(parent,0)+1
        if parent!='root':children.setdefault(parent,[]).append(row)
    for parent,rows in children.items():
        old=_store.values.get(_store.replies.get((context.url,parent)))
        known={row['id']:row for row in (old.items or [])} if old is not None and old.context is context else {}
        known.update({row['id']:row for row in rows})
        token=_store.put(Cursor(context,parent=parent,items=list(known.values())))
        _store.replies[(context.url,parent)]=token


def _complete_lineage(parents):
    verified={'root'}
    for identity in parents:
        trail=set();current=identity
        while current not in verified:
            if current in trail or current not in parents:return False
            trail.add(current);current=parents[current]
        verified.update(trail)
    return True


async def _fetch_portal_comment_json(target_url: str, source) -> dict:
    from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
    from .profile_directory_transport import DEFAULT_TRANSPORT_HEADERS

    safe_target = https_url(target_url)
    origin_host = (urlsplit(safe_target).hostname or "").lower().removeprefix("www.")
    headers = {**DEFAULT_TRANSPORT_HEADERS, "Accept": "application/json, text/plain, */*"}
    desc = getattr(source, "desc", None)
    eff_fn = getattr(source, "_effective_comments_cfg", None)
    comments_cfg = (
        eff_fn()
        if callable(eff_fn)
        else ((getattr(desc, "comments", None) or {}) if desc is not None else {})
    )
    configured_method = str(comments_cfg.get("method") or "").strip().upper()
    method = (
        configured_method
        if configured_method in ("GET", "POST")
        else ("POST" if "/threads/video-comments/" in safe_target else "GET")
    )
    if desc is not None:
        headers.update(desc.default_headers(source.source_url))
    if method == "POST":
        headers["X-Requested-With"] = "XMLHttpRequest"
        src_parts = urlsplit(source.source_url or safe_target)
        if src_parts.scheme and src_parts.netloc:
            headers.setdefault("Origin", f"{src_parts.scheme}://{src_parts.netloc}")

    last_exc: Exception | None = None
    for attempt in range(2):
        try:
            async with httpx.AsyncClient(
                transport=PublicHTTPSHttpxTransport(),
                follow_redirects=False,
                timeout=max(PAGE_REQUEST_SECONDS, 12),
                headers=headers,
            ) as client:
                current_url = safe_target
                req_method = method
                for _ in range(3):
                    resp = await client.request(req_method, current_url)
                    if resp.status_code in (404, 405) and req_method == "GET" and not configured_method:
                        req_method = "POST"
                        post_hdrs = {
                            **headers,
                            "X-Requested-With": "XMLHttpRequest",
                        }
                        src_parts = urlsplit(source.source_url or current_url)
                        if src_parts.scheme and src_parts.netloc:
                            post_hdrs.setdefault("Origin", f"{src_parts.scheme}://{src_parts.netloc}")
                        resp = await client.request("POST", current_url, headers=post_hdrs)
                    if resp.status_code in (301, 302, 303, 307, 308):
                        loc = resp.headers.get("location")
                        if not loc:
                            break
                        next_url = https_url(urljoin(current_url, loc))
                        next_host = (urlsplit(next_url).hostname or "").lower().removeprefix("www.")
                        same_owner = (
                            desc.matches_host(next_host)
                            if desc is not None
                            else next_host == origin_host
                        )
                        if not same_owner:
                            raise ValueError("comments_redirect_context_changed")
                        current_url = next_url
                        continue
                    break
                if resp.status_code in (429, 500, 502, 503, 504) and attempt == 0:
                    await asyncio.sleep(0.35)
                    continue
                resp.raise_for_status()
                return resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            last_exc = exc
            if attempt == 0 and not isinstance(exc, ValueError):
                await asyncio.sleep(0.35)
                continue
            raise
    if last_exc is not None:
        raise last_exc
    raise ValueError("comments_fetch_failed")


async def _html_initial(url,parent,sort=None):
    from urllib.parse import parse_qsl
    from selectolax.lexbor import LexborHTMLParser
    from .profile_hub_comment_sources import html_comment_source
    from .profile_directory_transport import fetch_source_html_shared
    if parent is not None:
        token=_store.replies.get((url,parent))
        if not token:raise HTTPException(410,detail={'code':'comments_reply_context_expired'})
        return _html_page(_store.get(token,url,parent))
    source=html_comment_source(url)
    if source is None:return {'status':'unsupported','source_url':url,'entries':[],'reported_total':None,'complete':False,'next_cursor':None,'sort':None,'supported_sorts':[]}
    from .watch_html_cache import (
        get_cached_watch_html,
        invalidate_cached_watch_html,
        put_cached_watch_html,
    )
    watch_url=source.watch_fetch_url()
    cached_watch=get_cached_watch_html(watch_url) or (get_cached_watch_html(url) if url!=watch_url else None)
    if cached_watch is not None:
        final,html=cached_watch
    else:
        final,html=await fetch_source_html_shared(source,watch_url)
        put_cached_watch_html(watch_url,final,html)
    tree=LexborHTMLParser(html);source.validate_watch_document(tree)
    total=source.engagement(html)['comment_count']
    supported_sorts=list(source.supported_comment_sorts(html))
    active_sort=(sort if sort in supported_sorts else supported_sorts[0]) if supported_sorts else None
    if getattr(source, 'uses_json_comment_api', False):
        initial_url, numeric_id = source.initial_comment_page_url(html, sort=active_sort)
        if initial_url and numeric_id:
            payload = await _fetch_portal_comment_json(initial_url, source)
            records, following, reported_total = source.parse_comment_json_payload(payload, numeric_id, 0, sort=active_sort)
            if total is None:
                total = reported_total
        else:
            records, following = [], None
    else:
        sort_page_url = source.comment_sort_page_url(html, active_sort)
        if sort_page_url:
            sort_parts = urlsplit(sort_page_url)
            class SortPageOwner:
                def normalize_url(self, value, **_):
                    safe_val = https_url(value)
                    other = urlsplit(safe_val)
                    if (other.hostname or '').removeprefix('www.') != (sort_parts.hostname or '').removeprefix('www.') \
                            or other.path != sort_parts.path or sorted(parse_qsl(other.query, keep_blank_values=True)) != sorted(parse_qsl(sort_parts.query, keep_blank_values=True)):
                        raise ValueError('comments_page_context_changed')
                    return sort_page_url
            _, sort_body = await fetch_source_html_shared(SortPageOwner(), sort_page_url)
            records = source.parse_comment_fragment(sort_body)
            following = source.next_comment_page(sort_body)
        else:
            structured=getattr(source,'initial_comment_records',None)
            structured_records=structured(html,final) if structured else None
            block_count=sum(1 for b in tree.css(source.block_selector) if not source._is_template_or_clone_block(b))
            if structured:
                if structured_records is None:
                    if total == 0:
                        records = []
                    else:
                        await asyncio.sleep(0.35)
                        retry_final, retry_html = await fetch_source_html_shared(source, watch_url)
                        retry_tree = LexborHTMLParser(retry_html)
                        try:
                            source.validate_watch_document(retry_tree)
                        except Exception:
                            invalidate_cached_watch_html(watch_url)
                            if url != watch_url:
                                invalidate_cached_watch_html(url)
                            raise
                        retry_total = source.engagement(retry_html)['comment_count']
                        retry_records = structured(retry_html, retry_final)
                        if retry_records is not None:
                            final, html, tree, total = retry_final, retry_html, retry_tree, retry_total
                            put_cached_watch_html(watch_url, final, html)
                            records = retry_records
                        elif retry_total == 0:
                            final, html, tree, total = retry_final, retry_html, retry_tree, retry_total
                            put_cached_watch_html(watch_url, final, html)
                            records = []
                        else:
                            invalidate_cached_watch_html(watch_url)
                            if url != watch_url:
                                invalidate_cached_watch_html(url)
                            raise ValueError('comments_not_confirmed')
                else:
                    records = structured_records
            elif not block_count:
                if total is not None and total > 0:
                    raise ValueError('comments_not_confirmed')
                records=[]
            else:
                # Removed comments remain source-provided tombstones; no removed/private
                # text is recovered. Legacy /comments keeps its previous filtering.
                records=source.parse(html,final,block_count,include_unavailable=True)
            following=source.next_comment_page(html)
    unique={row['id']:row for row in records}
    context=Context(url,'html',reported_total=total,
        config={'page_identity':following['identity']} if following else {},
        sort=active_sort,supported_sorts=supported_sorts)
    _remember_html_rows(context,list(unique.values()))
    context.snapshot_complete=following is None and total is not None and total==len(context.parents) and _complete_lineage(context.parents)
    return _html_page(Cursor(context,items=[row for row in unique.values() if row.get('parent')=='root'],following=following))


async def _html_remote_page(cursor):
    from urllib.parse import urlsplit,parse_qsl
    from .profile_hub_comment_sources import html_comment_source
    from .profile_directory_transport import fetch_source_html_shared
    context=cursor.context;target=cursor.query['url'];source=html_comment_source(context.url)
    if source is None:raise ValueError('comments_source_not_installed')
    parts=urlsplit(target)
    if source.comment_page_identity(target)!=context.config.get('page_identity'):raise ValueError('comments_page_context_changed')
    if getattr(source, 'uses_json_comment_api', False):
        payload = await _fetch_portal_comment_json(target, source)
        numeric_id = str(cursor.query.get('numeric_id') or '')
        page_zero = int(cursor.query.get('page_zero') or 0)
        records, following, _ = source.parse_comment_json_payload(payload, numeric_id, page_zero, sort=cursor.query.get('sort') or context.sort)
    else:
        class PageOwner:
            def normalize_url(self,value,**_):
                safe=https_url(value)
                other=urlsplit(safe)
                if (other.hostname or '').removeprefix('www.')!=(parts.hostname or '').removeprefix('www.') \
                        or other.path!=parts.path or sorted(parse_qsl(other.query,keep_blank_values=True))!=sorted(parse_qsl(parts.query,keep_blank_values=True)):
                    raise ValueError('comments_page_context_changed')
                return target
        _,body=await fetch_source_html_shared(PageOwner(),target)
        # This endpoint returns the source's comment fragment, not a whole watch
        # document. The wrapper supplies parser scope only; its contents are original.
        records=source.parse_comment_fragment(body)
        following=source.next_comment_page(body)
    if following and following['identity']!=context.config.get('page_identity'):
        raise ValueError('comments_page_context_changed')
    if following and following['url']==target:
        raise ValueError('comments_page_repeated')
    if not records and context.reported_total!=0 and not following:raise ValueError('comments_page_not_confirmed')
    _remember_html_rows(context,records)
    context.snapshot_complete=following is None and context.reported_total is not None and len(context.parents)==context.reported_total and _complete_lineage(context.parents)
    return _html_page(Cursor(context,items=[row for row in records if row.get('parent')=='root'],following=following))


async def read_comments_page(url,cursor_token=None,parent=None,sort=None):
    from .profile_hub_comments import youtube_identity,_read_source
    if sort is not None and not isinstance(sort, str):
        sort = getattr(sort, 'default', None)
    if sort is not None and sort not in ('popular','newest'):
        raise HTTPException(422,detail={'code':'invalid_comments_sort'})
    try:
        safe=https_url(url);identity=youtube_identity(safe)
        if identity is None:
            from .profile_hub_comment_sources import html_comment_source
            html_comment_source(safe)
    except (ValueError,ExecutionError) as exc:raise HTTPException(422,detail={'code':'invalid_comments_source'}) from exc
    try:
        async with asyncio.timeout(PAGE_TIMEOUT_SECONDS),_slots:
            if cursor_token:
                cursor=_store.get(cursor_token,safe,parent)
            elif identity is None:return await _html_initial(safe,parent,sort=sort)
            elif parent is not None:
                token=_store.replies.get((safe,parent))
                if not token:raise HTTPException(410,detail={'code':'comments_reply_context_expired'})
                cursor=_store.get(token,safe,parent);cursor_token=token
            else:
                from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
                from .profile_directory_transport import DEFAULT_TRANSPORT_HEADERS
                video_id,canonical=identity
                async with httpx.AsyncClient(transport=PublicHTTPSHttpxTransport(),follow_redirects=False,timeout=PAGE_REQUEST_SECONDS,
                        headers={**DEFAULT_TRANSPORT_HEADERS,'Accept-Encoding':'identity'}) as client:html=await _read_source(client,canonical)
                config,query=await asyncio.to_thread(_youtube_bootstrap,video_id,html)
                cursor=Cursor(Context(safe,'youtube',video_id,config,sort=sort or 'popular'),query=query)
                cursor_token=_store.put(cursor)
            async with cursor.lock:
                if cursor.response is None:
                    if cursor.context.kind=='html':
                        cursor.response=await _html_remote_page(cursor) if cursor.query is not None else _html_page(cursor)
                    else:cursor.response=await _youtube_page(cursor)
                    _store.update(cursor_token)
                return cursor.response
    except HTTPException:raise
    except (TimeoutError,httpx.TimeoutException) as exc:
        logger.warning("comments_page timeout url=%s err=%r", safe, exc)
        raise HTTPException(504,detail={'code':'comments_timeout'}) from exc
    except Exception as exc:
        logger.warning("comments_page unavailable url=%s err=%r", safe, exc)
        raise HTTPException(502,detail={'code':'comments_source_unavailable'}) from exc
