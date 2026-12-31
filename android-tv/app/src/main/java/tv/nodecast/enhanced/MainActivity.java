package tv.nodecast.enhanced;

import android.app.Activity;
import android.os.Bundle;
import android.net.Uri;
import android.view.KeyEvent;
import android.widget.*;
import androidx.media3.common.MediaItem;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.PlayerView;

public final class MainActivity extends Activity {
    private ExoPlayer player;
    private PlayerView video;
    private EditText address;
    private TextView status;
    private Uri selected;
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setPadding(32,24,32,24);
        address = new EditText(this);
        address.setSingleLine(true);
        address.setHint("HTTPS HLS or media URL");
        address.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        layout.addView(address);
        Button play = new Button(this);
        play.setText("Play stream");
        layout.addView(play);
        status = new TextView(this);
        status.setText("Enter an authorized HTTPS stream to test playback.");
        layout.addView(status);
        video = new PlayerView(this);
        video.setUseController(true);
        layout.addView(video,new LinearLayout.LayoutParams(-1,0,1));
        setContentView(layout);
        address.setId(android.view.View.generateViewId());
        play.setId(android.view.View.generateViewId());
        video.setId(android.view.View.generateViewId());
        address.setNextFocusDownId(play.getId());
        play.setNextFocusUpId(address.getId());
        play.setNextFocusDownId(video.getId());
        video.setNextFocusUpId(play.getId());
        play.setOnClickListener(v -> {
            Uri uri=Uri.parse(address.getText().toString().trim());
            if(!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost()==null || uri.getUserInfo()!=null){
                status.setText("A valid HTTPS URL without embedded credentials is required."); return;
            }
            selected=uri;
            startPlayback();
            video.requestFocus();
        });
        address.requestFocus();
    }
    private void startPlayback(){
        if(selected==null)return;
        if(player==null){
            player=new ExoPlayer.Builder(this).build();
            video.setPlayer(player);
            player.addListener(new androidx.media3.common.Player.Listener(){
                @Override public void onPlayerError(androidx.media3.common.PlaybackException error){
                    status.setText("Playback failed ("+error.errorCode+")");
                }
                @Override public void onPlaybackStateChanged(int state){
                    if(state==androidx.media3.common.Player.STATE_READY)status.setText("Ready");
                    else if(state==androidx.media3.common.Player.STATE_BUFFERING)status.setText("Buffering");
                    else if(state==androidx.media3.common.Player.STATE_ENDED)status.setText("Ended");
                }
            });
        }
        player.setMediaItem(MediaItem.fromUri(selected));
        player.prepare();
        player.play();
    }
    @Override protected void onStop(){
        if(player!=null){video.setPlayer(null);player.release();player=null;}
        super.onStop();
    }
    @Override public boolean dispatchKeyEvent(KeyEvent event){
        if(player!=null && event.getAction()==KeyEvent.ACTION_DOWN && event.getKeyCode()==KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE){
            if(player.isPlaying())player.pause();else player.play();
            return true;
        }
        return super.dispatchKeyEvent(event);
    }
}
