#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include "client.h"

extern int av_jni_set_java_vm(void *, void *);
extern int av_jni_set_android_app_ctx(void *, void *);

#define API(name) JNIEXPORT JNICALL Java_dev_anime_player_Engine_##name
typedef struct {
    mpv_handle *mpv;
    jobject surface;
} Player;

// Engine calls run on the playback thread. FFmpeg retains the application
// context across sessions, never an Activity or a Surface.
static jobject app;

static void release(JNIEnv *env, Player *p) {
    if (p->mpv) mpv_terminate_destroy(p->mpv);
    if (p->surface) (*env)->DeleteGlobalRef(env, p->surface);
    free(p);
}

jlong API(create)(JNIEnv *env, jobject self, jobject context, jobject surface) {
    JavaVM *vm;
    if ((*env)->GetJavaVM(env, &vm) != JNI_OK) return 0;
    av_jni_set_java_vm(vm, NULL);
    if (!app) {
        app = (*env)->NewGlobalRef(env, context);
        av_jni_set_android_app_ctx(app, NULL);
    }

    Player *p = calloc(1, sizeof(*p));
    if (!p) return 0;
    p->surface = (*env)->NewGlobalRef(env, surface);
    mpv_handle *m = p->mpv = mpv_create();
    int64_t wid = (intptr_t)p->surface;
    if (!m || !wid || mpv_set_option(m, "wid", MPV_FORMAT_INT64, &wid) < 0) goto fail;
    const char *opts[][2] = {
        {"vo", "gpu"}, {"gpu-context", "android"}, {"hwdec", "mediacodec,mediacodec-copy"},
        {"ao", "audiotrack,opensles"}, {"idle", "yes"}, {"keep-open", "yes"},
        {"pause", "yes"}, {"osc", "no"}, {"osd-level", "0"},
        {"alang", "jpn,ja"}, {"slang", "eng,en"}, {"sub-auto", "no"},
        {"audio-file-auto", "no"}, {"load-scripts", "no"}, {"ytdl", "no"},
        {"embeddedfonts", "yes"}, {"sub-ass", "yes"}, {NULL, NULL}
    };
    for (int i = 0; opts[i][0]; ++i)
        mpv_set_option_string(m, opts[i][0], opts[i][1]);
    if (mpv_initialize(m) < 0) goto fail;
    return (intptr_t)p;
fail:
    release(env, p);
    return 0;
}

void API(destroy)(JNIEnv *env, jobject self, jlong handle) {
    release(env, (Player *)(intptr_t)handle);
}

// Moves the engine to another Surface, or off the last one with null. The video output has to be shut before.
jint API(surface)(JNIEnv *env, jobject self, jlong handle, jobject surface) {
    Player *p = (Player *)(intptr_t)handle;
    jobject held = surface ? (*env)->NewGlobalRef(env, surface) : NULL;
    if (surface && !held) return MPV_ERROR_NOMEM;
    int64_t wid = (intptr_t)held;
    int result = mpv_set_option(p->mpv, "wid", MPV_FORMAT_INT64, &wid);
    if (result < 0) {
        if (held) (*env)->DeleteGlobalRef(env, held);
        return result;
    }
    if (p->surface) (*env)->DeleteGlobalRef(env, p->surface);
    p->surface = held;
    return result;
}

// Commands use only internal ASCII names, numeric values and fd:// descriptors.
jint API(command)(JNIEnv *env, jobject self, jlong handle, jobjectArray args) {
    Player *p = (Player *)(intptr_t)handle;
    jsize n = (*env)->GetArrayLength(env, args);
    if (n < 1 || n > 8) return MPV_ERROR_INVALID_PARAMETER;
    const char *argv[9] = {NULL};
    jstring values[8];
    int i = 0, result = MPV_ERROR_NOMEM;
    for (; i < n; ++i) {
        values[i] = (*env)->GetObjectArrayElement(env, args, i);
        argv[i] = (*env)->GetStringUTFChars(env, values[i], NULL);
        if (!argv[i]) goto done;
    }
    result = mpv_command(p->mpv, argv);
done:
    while (i > 0) {
        --i;
        (*env)->ReleaseStringUTFChars(env, values[i], argv[i]);
    }
    return result;
}

jbyteArray API(read)(JNIEnv *env, jobject self, jlong handle, jstring property) {
    Player *p = (Player *)(intptr_t)handle;
    const char *key = (*env)->GetStringUTFChars(env, property, NULL);
    if (!key) return NULL;
    char *value = mpv_get_property_string(p->mpv, key);
    (*env)->ReleaseStringUTFChars(env, property, key);
    if (!value) return NULL;
    // Track names are standard UTF-8, not JNI modified UTF-8.
    size_t size = strlen(value);
    jbyteArray out = (*env)->NewByteArray(env, size);
    if (out) (*env)->SetByteArrayRegion(env, out, 0, size, (jbyte *)value);
    mpv_free(value);
    return out;
}

jint API(poll)(JNIEnv *env, jobject self, jlong handle) {
    Player *p = (Player *)(intptr_t)handle;
    for (;;) {
        mpv_event *e = mpv_wait_event(p->mpv, 0);
        switch (e->event_id) {
            case MPV_EVENT_NONE: return 0;
            case MPV_EVENT_FILE_LOADED: return 1;
            case MPV_EVENT_END_FILE: {
                mpv_event_end_file *end = e->data;
                if (end->reason == MPV_END_FILE_REASON_ERROR) return -1;
                break;
            }
            case MPV_EVENT_SHUTDOWN: return -1;
            default: break;
        }
    }
}
