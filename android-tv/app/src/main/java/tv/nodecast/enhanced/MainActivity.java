package tv.nodecast.enhanced;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.widget.*;
import android.view.View;
import android.net.Uri;
import androidx.media3.common.MediaItem;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import okhttp3.OkHttpClient;
import java.io.IOException;
import androidx.media3.ui.PlayerView;
import org.json.*;
import java.util.*;
import java.util.concurrent.*;

public final class MainActivity extends Activity {
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private final Handler handler=new Handler(Looper.getMainLooper());
    private NodeCastClient client;
    private ExoPlayer player;
    private PlayerView video;
    private LinearLayout list,root;
    private TextView status;
    private JSONObject lease;
    private String tunedSource,tunedItem;
    private LinearLayout guide;
    private TextView programmeDetails;
    private Button guideButton;
    private String source,cursor;
    private boolean busy,closed,foreground;
    private String profile,activeVod,activeTitle;
    private final Runnable checkpoint=new Runnable(){public void run(){savePosition();handler.postDelayed(this,10000);}};
    private final Runnable heartbeat=new Runnable(){public void run(){
        if(closed)return;
        work(()->{if(lease!=null)client.request("GET",lease.getString("statusUrl"),null);});
        handler.postDelayed(this,30000);
    }};
    interface Job {void run() throws Exception;}
    private void work(Job job){
        if(busy||closed)return;
        busy=true;
        worker.execute(()->{try{job.run();}catch(Exception e){ui(()->status.setText("Request failed: "+e.getMessage()));}finally{ui(()->busy=false);}});
    }
    private void ui(Runnable r){runOnUiThread(()->{if(!closed)r.run();});}
    private Button button(LinearLayout parent,String label,Runnable action){
        Button b=new Button(this);b.setText(label);b.setFocusable(true);parent.addView(b);b.setOnClickListener(v->action.run());return b;
    }
    @Override public void onCreate(Bundle state){
        super.onCreate(state);
        root=new LinearLayout(this);root.setOrientation(1);root.setPadding(24,16,24,16);
        status=new TextView(this);root.addView(status);setContentView(root);
        root.setBackgroundColor(0xff14151f);status.setTextColor(0xffeeeeff);status.setTextSize(20);
        status.setText("Connect to your Windows NodeCast server");
        EditText server=new EditText(this);server.setSingleLine(true);server.setHint("HTTPS NodeCast server");
        server.setText(getPreferences(0).getString("server",""));root.addView(server);
        EditText fingerprint=new EditText(this);fingerprint.setSingleLine(true);fingerprint.setHint("Pairing code or full fingerprint");
        fingerprint.setText(getPreferences(0).getString("fingerprint",""));root.addView(fingerprint);
        TextView help=new TextView(this);help.setText("On Windows, right-click the NodeCast tray icon. Choose Android connection details. Both devices must be on the same network.");help.setTextColor(0xffc6c7d9);root.addView(help);
        button(root,"Paste connection details",()->{
            android.content.ClipboardManager clipboard=(android.content.ClipboardManager)getSystemService(CLIPBOARD_SERVICE);
            if(clipboard==null||!clipboard.hasPrimaryClip()){status.setText("Copy Android connection details from Windows first.");return;}
            android.content.ClipData clip=clipboard.getPrimaryClip();
            if(clip==null||clip.getItemCount()==0){status.setText("Clipboard is empty.");return;}
            CharSequence value=clip.getItemAt(0).coerceToText(this);
            if(value==null||value.length()>16384){status.setText("Invalid connection details.");return;}
            String details=value.toString();
            java.util.regex.Matcher address=java.util.regex.Pattern.compile("(?m)^https://[^\\s]+$").matcher(details);
            java.util.regex.Matcher hash=java.util.regex.Pattern.compile("(?m)^[0-9a-fA-F]{64}$").matcher(details);
            if(!address.find()||!hash.find()){status.setText("Clipboard does not contain Windows connection details.");return;}
            server.setText(address.group());fingerprint.setText(hash.group());status.setText("Verify these details against your Windows tray before signing in.");
        });
        EditText user=new EditText(this);user.setSingleLine(true);user.setHint("Username");root.addView(user);
        EditText password=new EditText(this);password.setSingleLine(true);password.setHint("Password");password.setInputType(129);root.addView(password);
        button(root,"Sign in",()->{
            if(busy)return;
            String url=server.getText().toString().trim(),name=user.getText().toString(),secret=password.getText().toString();
            String pin=fingerprint.getText().toString().trim();
            String normalized=pin.replace(":","").replace(" ","").replace("-","");
            if(!url.trim().toLowerCase(Locale.ROOT).startsWith("https://")){status.setText("Enter the HTTPS address shown in the Windows tray.");server.requestFocus();return;}
            if(!normalized.matches("(?:[0-9a-fA-F]{20}|[0-9a-fA-F]{64})")){status.setText("Enter the Windows pairing code or full fingerprint.");fingerprint.requestFocus();return;}
            if(name.trim().isEmpty()||secret.isEmpty()){status.setText("Enter your NodeCast username and password.");return;}
            password.setText("");
            work(()->{
                String verifiedPin=normalized.length()==20?NodeCastClient.pair(url,normalized):normalized;
                NodeCastClient next=new NodeCastClient(url,verifiedPin);next.login(name,secret);
                JSONArray sources=next.sources();client=next;
                ui(()->{getPreferences(0).edit().putString("server",url).putString("fingerprint",verifiedPin).apply();profile=Uri.encode(url)+"|"+Uri.encode(verifiedPin.toUpperCase(Locale.ROOT))+"|"+Uri.encode(name);showBrowser(sources);});
            });
        });
        for(int i=0;i<root.getChildCount();i++){View v=root.getChildAt(i);if(v instanceof EditText){((EditText)v).setTextColor(0xffeeeeff);((EditText)v).setHintTextColor(0xffaeb0c7);}}
        server.requestFocus();
    }
    private void showBrowser(JSONArray sources){
        root.removeAllViews();root.addView(status);status.setText("Select a source or favourite");
        LinearLayout controls=new LinearLayout(this);root.addView(controls);
        button(controls,"Continue watching",()->continueWatching());
        button(controls,"Recordings",()->loadRecordings());
        button(controls,"Favourites",()->work(()->{JSONArray rows=client.favorites();ui(()->showRows(rows,null,true,false));}));
        ScrollView scroll=new ScrollView(this);list=new LinearLayout(this);list.setOrientation(1);scroll.addView(list);
        root.addView(scroll,new LinearLayout.LayoutParams(-1,0,1));
        LinearLayout playback=new LinearLayout(this);root.addView(playback);
        guideButton=button(playback,"Guide",()->{if(tunedSource!=null)loadGuide(tunedSource,tunedItem);});
        guideButton.setId(View.generateViewId());
        button(playback,"Pause / Play",()->{if(player!=null){if(player.isPlaying())player.pause();else player.play();}});
        button(playback,"-30 sec",()->{if(player!=null&&player.isCurrentMediaItemSeekable())player.seekTo(Math.max(0,player.getCurrentPosition()-30000));});
        button(playback,"+30 sec",()->{if(player!=null&&player.isCurrentMediaItemSeekable()){long end=player.getDuration();if(end>0)player.seekTo(Math.min(end,player.getCurrentPosition()+30000));}});
        button(playback,"Go Live",()->{if(player!=null){player.seekToDefaultPosition();player.play();}});
        programmeDetails=new TextView(this);programmeDetails.setTextColor(0xffe2e9f5);programmeDetails.setMaxLines(3);programmeDetails.setEllipsize(android.text.TextUtils.TruncateAt.END);root.addView(programmeDetails);
        ScrollView guideScroll=new ScrollView(this);guide=new LinearLayout(this);guide.setOrientation(1);guideScroll.addView(guide);
        root.addView(guideScroll,new LinearLayout.LayoutParams(-1,0,1));
        video=new PlayerView(this);root.addView(video,new LinearLayout.LayoutParams(-1,0,2));
        for(int i=0;i<sources.length();i++){
            JSONObject s=sources.optJSONObject(i);if(s==null||!s.optBoolean("enabled",true))continue;
            String id=s.optString("id");button(controls,s.optString("name"),()->load(id,null));
            if("xtream".equals(s.optString("type"))){
                button(controls,"Movies",()->vodCategories(id,false));
                button(controls,"Series",()->vodCategories(id,true));
            }
        }
        controls.getChildAt(0).requestFocus();
    }
    private String vodBase(String sid){return "api/proxy/xtream/"+Uri.encode(sid)+"/";}
    private void vodCategories(String sid,boolean series){
        work(()->{
            JSONArray rows=(JSONArray)client.request("GET",vodBase(sid)+(series?"series_categories":"vod_categories"),null);
            ui(()->{
                list.removeAllViews();status.setText(series?"TV series categories":"Movie categories");
                for(int i=0;i<rows.length();i++){
                    JSONObject row=rows.optJSONObject(i);if(row==null)continue;
                    button(list,row.optString("category_name"),()->vodItems(sid,series,row.optString("category_id")));
                }
                if(list.getChildCount()>0)list.getChildAt(0).requestFocus();
            });
        });
    }
    private void vodItems(String sid,boolean series,String category){
        work(()->{
            JSONArray rows=(JSONArray)client.request("GET",vodBase(sid)+(series?"series":"vod_streams")+"?category_id="+Uri.encode(category),null);
            ui(()->{
                list.removeAllViews();button(list,"Back to categories",()->vodCategories(sid,series));
                for(int i=0;i<rows.length();i++){
                    JSONObject row=rows.optJSONObject(i);if(row==null)continue;
                    String id=row.optString(series?"series_id":"stream_id");
                    button(list,row.optString("name"),()->{if(series)episodes(sid,id,category);else playVod(sid,"movie",id,null,row.optString("name"));});
                }
                list.getChildAt(0).requestFocus();
            });
        });
    }
    private void episodes(String sid,String seriesId,String category){
        work(()->{
            JSONObject info=(JSONObject)client.request("GET",vodBase(sid)+"series_info?series_id="+Uri.encode(seriesId),null);
            JSONObject seasons=info.optJSONObject("episodes");
            ui(()->{
                list.removeAllViews();button(list,"Back to series",()->vodItems(sid,true,category));
                if(seasons==null)return;
                ArrayList<String> keys=new ArrayList<>();seasons.keys().forEachRemaining(keys::add);
                keys.sort(Comparator.comparingInt(k->{try{return Integer.parseInt(k);}catch(Exception e){return Integer.MAX_VALUE;}}));
                for(String season:keys){
                    JSONArray rows=seasons.optJSONArray(season);if(rows==null)continue;
                    for(int i=0;i<rows.length();i++){
                        JSONObject row=rows.optJSONObject(i);if(row==null)continue;
                        button(list,"S"+season+" E"+row.optString("episode_num")+" "+row.optString("title"),()->playVod(sid,"series",row.optString("id"),seriesId,row.optString("title")));
                    }
                }
                list.getChildAt(0).requestFocus();
            });
        });
    }
    private void playVod(String sid,String kind,String id,String seriesId,String title){
        work(()->{
            detach();
            String path="api/proxy/native-vod/"+Uri.encode(sid)+"/"+kind+"/"+Uri.encode(id);
            if(seriesId!=null)path+="?seriesId="+Uri.encode(seriesId);
            playSession(new JSONObject().put("playlistUrl",path).put("vod",true).put("title",title),null,id,false);
        });
    }
    private android.content.SharedPreferences history(){return getSharedPreferences("vod-history",MODE_PRIVATE);}
    private void savePosition(){
        if(activeVod==null||player==null||player.getPlaybackState()==androidx.media3.common.Player.STATE_IDLE)return;
        long position=player.getCurrentPosition(),duration=player.getDuration();
        if(duration<=0)return;
        String key=profile+"|"+activeVod;
        if(player.getPlaybackState()==androidx.media3.common.Player.STATE_ENDED||duration-position<30000){history().edit().remove(key).apply();return;}
        if(position<5000)return;
        try{history().edit().putString(key,new JSONObject().put("position",position).put("title",activeTitle).put("updated",System.currentTimeMillis()).toString()).apply();}catch(JSONException ignored){}
    }
    private void continueWatching(){
        savePosition();list.removeAllViews();status.setText("Continue watching");
        String prefix=profile+"|";
        ArrayList<Map.Entry<String,?>> entries=new ArrayList<>(history().getAll().entrySet());
        entries.sort((a,b)->Long.compare(updated(b.getValue()),updated(a.getValue())));
        for(Map.Entry<String,?> entry:entries){
            if(!entry.getKey().startsWith(prefix))continue;
            String path=entry.getKey().substring(prefix.length());
            if(!path.matches("api/proxy/native-vod/[0-9]+/(movie|series)/[0-9]+(\\?seriesId=[0-9]+)?"))continue;
            try{
                JSONObject row=new JSONObject(String.valueOf(entry.getValue()));
                button(list,row.optString("title")+" — "+row.optLong("position")/60000+" min",()->work(()->{
                    detach();playSession(new JSONObject().put("playlistUrl",path).put("vod",true).put("title",row.optString("title")),null,row.optString("title"),false);
                }));
            }catch(JSONException ignored){}
        }
        if(list.getChildCount()>0)list.getChildAt(0).requestFocus();
    }
    private long updated(Object value){try{return new JSONObject(String.valueOf(value)).optLong("updated");}catch(Exception e){return 0;}}
    private void loadRecordings(){
        work(()->{
            JSONArray rows=(JSONArray)client.request("GET","api/recordings",null);
            ui(()->{
                list.removeAllViews();
                for(int i=0;i<rows.length();i++){
                    JSONObject row=rows.optJSONObject(i);if(row==null)continue;
                    String id=row.optString("id"),state=row.optString("state");
                    Button b=button(list,row.optString("title")+" ("+state+")",()->{
                        work(()->{
                            detach();
                            playSession(new JSONObject().put("playlistUrl","api/recordings/"+Uri.encode(id)+"/media").put("recording",true),null,id,false);
                        });
                    });
                    b.setEnabled("completed".equals(state));
                }
                status.setText("Recordings");
            });
        });
    }
    private void load(String id,String next){
        work(()->{JSONObject page=client.channels(id,next);ui(()->{
            source=id;cursor=page.isNull("nextCursor")?null:page.optString("nextCursor",null);
            showRows(page.optJSONArray("items"),id,false,next!=null);
            if(cursor!=null)button(list,"More channels",()->load(source,cursor));
        });});
    }
    private void showRows(JSONArray rows,String id,boolean favorites,boolean append){
        if(!append)list.removeAllViews();
        else if(list.getChildCount()>0)list.removeViewAt(list.getChildCount()-1);
        final int firstNew=list.getChildCount();
        if(rows==null)return;
        if(favorites){
            for(int i=0;i<rows.length();i++){
                JSONObject row=rows.optJSONObject(i);if(row==null)continue;
                addChannelButton(row,row.optString("sourceId"),row.optString("streamId"),true);
            }
        }else{
            for(List<JSONObject> group:NativeChannelGroups.group(rows)){
                JSONObject row=group.get(0);
                if(group.size()==1){addChannelButton(row,id,row.optString("stream_id"),false);continue;}
                String[] labels=new String[group.size()];
                for(int i=0;i<group.size();i++)labels[i]=group.get(i).optString("name");
                Button b=button(list,labels[0]+" ("+group.size()+" versions)",()->{
                    if(busy)return;
                    new android.app.AlertDialog.Builder(this)
                        .setTitle("Choose channel version")
                        .setItems(labels,(dialog,index)->tune(id,group.get(index).optString("stream_id")))
                        .setNegativeButton("Cancel",null).show();
                });
                b.setOnLongClickListener(v->{
                    if(busy)return true;
                    new android.app.AlertDialog.Builder(this)
                        .setTitle("Add version to favourites")
                        .setItems(labels,(dialog,index)->work(()->{
                            client.favorite(id,group.get(index).optString("stream_id"),true);
                            ui(()->status.setText("Favourite added"));
                        })).setNegativeButton("Cancel",null).show();
                    return true;
                });
            }
        }
        if(list.getChildCount()>0)list.getChildAt(Math.min(firstNew,list.getChildCount()-1)).requestFocus();
    }
    private void addChannelButton(JSONObject row,String sid,String item,boolean favorites){
        Button b=button(list,row.optString("name"),()->tune(sid,item));
        b.setOnLongClickListener(v->{work(()->{client.favorite(sid,item,!favorites);ui(()->status.setText(favorites?"Favourite removed":"Favourite added"));});return true;});
    }
    private void loadGuide(String sid,String item){
        work(()->{
            String path="api/proxy/native-guide/"+Uri.encode(sid)+"/"+Uri.encode(item);
            JSONObject result=(JSONObject)client.request("GET",path,null);
            JSONArray rows=result.optJSONArray("programmes");
            ui(()->{
                guide.removeAllViews();guideButton.setNextFocusDownId(View.NO_ID);programmeDetails.setText("Programme guide");
                if(rows==null||rows.length()==0){programmeDetails.setText("No guide data available");return;}
                java.text.DateFormat format=java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT,java.text.DateFormat.SHORT);
                Button previous=null, initial=null;
                long now=System.currentTimeMillis();
                for(int i=0;i<rows.length();i++){
                    JSONObject row=rows.optJSONObject(i);if(row==null)continue;
                    long start=row.optLong("start"),end=row.optLong("stop");
                    boolean replayAvailable=row.optBoolean("replayAvailable");
                    String title=row.optString("title"),description=row.optString("description","");
                    String detail=format.format(new Date(start))+" – "+format.format(new Date(end))+"  "+title+"\n"+description;
                    Button b=button(guide,(replayAvailable?"Replay: ":"")+format.format(new Date(start))+" "+title,()->{
                        programmeDetails.setText(detail);
                        if(replayAvailable)replay(sid,item,start,end);
                        else if(start<=System.currentTimeMillis()&&end>System.currentTimeMillis())tune(sid,item);
                    });
                    b.setId(View.generateViewId());
                    b.setAllCaps(false);
                    b.setTextSize(14);
                    b.setMinHeight((int)(42*getResources().getDisplayMetrics().density));
                    b.setMinimumHeight((int)(42*getResources().getDisplayMetrics().density));
                    b.setGravity(android.view.Gravity.CENTER_VERTICAL|android.view.Gravity.START);
                    b.setTextColor(0xffe2e9f5);
                    b.setBackgroundColor(0xff252d3c);
                    b.setOnFocusChangeListener((v,focused)->{
                        b.setBackgroundColor(focused?0xffe2e9f5:0xff252d3c);
                        b.setTextColor(focused?0xff18212e:0xffe2e9f5);
                        if(focused)programmeDetails.setText(detail);
                    });
                    b.setNextFocusUpId(previous==null?guideButton.getId():previous.getId());
                    if(previous!=null)previous.setNextFocusDownId(b.getId());
                    else guideButton.setNextFocusDownId(b.getId());
                    if(start<=now&&now<end)initial=b;
                    previous=b;
                }
                if(previous!=null)previous.setNextFocusDownId(previous.getId());
                if(initial!=null)initial.requestFocus();
                else if(guide.getChildCount()>0)guide.getChildAt(0).requestFocus();
            });
        });
    }
    private void replay(String sid,String item,long start,long end){
        work(()->{
            detach();
            JSONObject body=new JSONObject().put("itemId",item).put("startAt",start).put("endAt",end);
            JSONObject archive=(JSONObject)client.request("POST","api/archive/sources/"+Uri.encode(sid)+"/start",body);
            lease=archive;
            boolean ready=false;
            for(int i=0;i<45;i++){
                JSONObject state=(JSONObject)client.request("GET",archive.getString("statusUrl"),null);
                if(state.optBoolean("ready")||state.optInt("segmentCount")>0){ready=true;break;}
                Thread.sleep(1000);
            }
            if(!ready){detach();throw new IllegalStateException("Replay not ready");}
            playSession(archive,sid,item,true);
        });
    }
    private void tune(String sid,String item){
        work(()->{
            detach();
            JSONObject attached=client.attach(sid,item);lease=attached;
            boolean ready=false;
            for(int i=0;i<30;i++){
                JSONObject state=(JSONObject)client.request("GET",attached.getString("statusUrl"),null);
                if(state.optInt("segmentCount")>0){ready=true;break;}
                Thread.sleep(1000);
            }
            if(!ready){detach();throw new IllegalStateException("Timeshift buffer did not become ready");}
            playSession(attached,sid,item,false);
        });
    }
    private void playSession(JSONObject session,String sid,String item,boolean archive) throws Exception {
        java.net.URI uri=client.resolve(session.getString("playlistUrl"));
        ui(()->{
                if(!foreground)return;
                tunedSource=sid;tunedItem=item;
                savePosition();handler.removeCallbacks(checkpoint);
                if(player!=null)player.release();
                activeVod=session.optBoolean("vod")?session.optString("playlistUrl"):null;
                activeTitle=session.optString("title",item);
                OkHttpClient transport=client.mediaTransport()
                    .addInterceptor(chain->{
                        try{
                            java.net.URI target=client.resolve(chain.request().url().toString());
                            String scoped=client.cookieHeader(target);
                            return chain.proceed(chain.request().newBuilder().removeHeader("Cookie").header("Cookie",scoped).build());
                        }catch(Exception error){throw new IOException("Media request rejected",error);}
                    }).build();
                OkHttpDataSource.Factory http=new OkHttpDataSource.Factory(transport);
                player=new ExoPlayer.Builder(this).setMediaSourceFactory(new DefaultMediaSourceFactory(http)).build();
                video.setPlayer(player);
                player.setMediaItem(new MediaItem.Builder().setUri(Uri.parse(uri.toString())).setMimeType(session.optBoolean("vod")?null:session.optBoolean("recording")?"video/mp2t":"application/x-mpegURL").build());
                if(activeVod!=null){
                    try{long position=new JSONObject(history().getString(profile+"|"+activeVod,"{}")).optLong("position");if(position>0)player.seekTo(position);}catch(JSONException ignored){}
                    handler.postDelayed(checkpoint,10000);
                }
                player.prepare();player.play();video.requestFocus();status.setText((archive?"Replay: ":"Playing ")+item);
                handler.removeCallbacks(heartbeat);handler.postDelayed(heartbeat,30000);
        });
    }
    private void detach() throws Exception{
        JSONObject old=lease;lease=null;
        if(old!=null){if(old.has("stopUrl"))client.request("POST",old.getString("stopUrl"),null);else client.request("POST",old.getString("detachUrl"),new JSONObject().put("viewerLeaseId",old.getString("viewerLeaseId")));}
    }
    @Override protected void onStart(){super.onStart();foreground=true;}
    @Override protected void onStop(){
        foreground=false;
        handler.removeCallbacks(heartbeat);handler.removeCallbacks(checkpoint);savePosition();
        if(player!=null){video.setPlayer(null);player.release();player=null;}
        worker.execute(()->{try{detach();}catch(Exception ignored){}});
        super.onStop();
    }
    @Override protected void onDestroy(){closed=true;handler.removeCallbacksAndMessages(null);worker.shutdown();super.onDestroy();}
}
