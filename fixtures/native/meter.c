
#if MODE == 3
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 199309L
#endif
#endif

#include <stdint.h>
#include <time.h>

struct sample_out {
    int32_t reading;
    int32_t flags;
    int32_t scale;
};
#ifndef MODE
#define MODE 0
#endif

int read_v1(int32_t count, int32_t spread, int32_t gain, struct sample_out *out) {
    (void)gain;
    out->reading = count * spread;
    out->flags = out->reading == 0 ? 1 : 0;
    out->scale = 1;
    return 0;
}
__asm__(".symver read_v1,heat_read@HEAT_1.0");

#if MODE != 1
int read_v2(int32_t count, int32_t spread, int32_t gain, struct sample_out *out) {
#if MODE == 3
    /* 迟滞样本：新版入口每次调用停顿 450ms，用于统一截止下的超时分级演练。 */
    struct timespec pause = { 0, 450L * 1000L * 1000L };
    nanosleep(&pause, 0);
#endif
    if (count > 4000) return 9;
    out->reading = (count * spread * gain + 50) / 100;
    if (MODE == 2 && gain >= 120) out->reading += 3;
    out->flags = out->reading == 0 ? 1 : 0;
    out->scale = 100;
    return 0;
}
__asm__(".symver read_v2,heat_read@@HEAT_2.0");
#endif

