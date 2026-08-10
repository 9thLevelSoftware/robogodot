#define _DARWIN_C_SOURCE

#include <sys/types.h>
#include <sys/stat.h>
#include <dirent.h>
#include <fcntl.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define ARG_COUNT 10
#define COPY_BUFFER_SIZE (64U * 1024U)
#define MAX_ENTRIES 1000000U
#define MAX_TOTAL_BYTES (512ULL * 1024ULL * 1024ULL)

typedef struct {
    char *name;
    struct stat st;
} entry_t;

typedef struct {
    entry_t *items;
    size_t count;
    size_t capacity;
} entry_list_t;

typedef struct {
    uint64_t dev;
    uint64_t ino;
} identity_t;

static int fail_message(const char *message) {
    fprintf(stderr, "runtime source copy failed: %s\n", message);
    return -1;
}

static int fail_errno(const char *operation) {
    fprintf(stderr, "runtime source copy failed: %s: %s\n", operation, strerror(errno));
    return -1;
}

static bool is_control(unsigned char value) {
    return value < 0x20U || value == 0x7fU;
}

static bool is_canonical_absolute_path(const char *path) {
    if (path == NULL || path[0] != '/') return false;
    size_t length = strlen(path);
    if (length == 0 || length >= PATH_MAX || path[0] != '/') return false;
    if (length > 1 && path[length - 1] == '/') return false;
    for (size_t i = 0; i < length; i++) {
        if (is_control((unsigned char)path[i])) return false;
    }
    size_t component_start = 1;
    while (component_start < length) {
        size_t component_end = component_start;
        while (component_end < length && path[component_end] != '/') component_end++;
        size_t component_length = component_end - component_start;
        if (component_length == 0 || component_length > NAME_MAX) return false;
        if ((component_length == 1 && path[component_start] == '.') ||
            (component_length == 2 && path[component_start] == '.' && path[component_start + 1] == '.')) return false;
        if (component_end < length) component_start = component_end + 1;
        else component_start = component_end;
    }
    return true;
}

static bool parse_identity(const char *value, identity_t *out) {
    if (value == NULL || value[0] == '\0') return false;
    for (size_t i = 0; value[i] != '\0'; i++) {
        if (value[i] < '0' || value[i] > '9') return false;
    }
    errno = 0;
    char *end = NULL;
    unsigned long long parsed = strtoull(value, &end, 10);
    if (errno == ERANGE || end == value || *end != '\0') return false;
    out->dev = (uint64_t)parsed;
    return true;
}

static bool identity_matches(const struct stat *st, identity_t identity) {
    return (uint64_t)st->st_dev == identity.dev && (uint64_t)st->st_ino == identity.ino;
}

static int copy_identity(const char *dev_value, const char *ino_value, identity_t *out) {
    identity_t dev = {0, 0};
    identity_t ino = {0, 0};
    if (!parse_identity(dev_value, &dev) || !parse_identity(ino_value, &ino)) return -1;
    out->dev = dev.dev;
    out->ino = ino.dev;
    return 0;
}

static int open_absolute_directory(const char *path) {
    if (!is_canonical_absolute_path(path)) return fail_message("malformed absolute path");
    int current = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (current < 0) return fail_errno("open root directory");
    size_t length = strlen(path);
    size_t component_start = 1;
    while (component_start < length) {
        size_t component_end = component_start;
        while (component_end < length && path[component_end] != '/') component_end++;
        size_t component_length = component_end - component_start;
        char component[NAME_MAX + 1];
        memcpy(component, path + component_start, component_length);
        component[component_length] = '\0';
        int next = openat(current, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (next < 0) {
            int saved = errno;
            close(current);
            errno = saved;
            return fail_errno("open directory component");
        }
        if (close(current) != 0) {
            int saved = errno;
            close(next);
            errno = saved;
            return fail_errno("close directory component");
        }
        current = next;
        component_start = component_end < length ? component_end + 1 : component_end;
    }
    return current;
}

static int derive_parent_path(const char *path, char **out_parent, char **out_name) {
    size_t length = strlen(path);
    const char *last_slash = strrchr(path, '/');
    if (last_slash == NULL || last_slash == path + length - 1) return fail_message("malformed destination path");
    size_t name_length = strlen(last_slash + 1);
    if (name_length == 0 || name_length > NAME_MAX) return fail_message("malformed destination name");
    char *name = strndup(last_slash + 1, name_length);
    if (name == NULL) return fail_errno("allocate destination name");
    size_t parent_length = (size_t)(last_slash - path);
    if (parent_length == 0) parent_length = 1;
    char *parent = malloc(parent_length + 1);
    if (parent == NULL) {
        free(name);
        return fail_errno("allocate destination parent");
    }
    if (last_slash == path) {
        parent[0] = '/';
        parent[1] = '\0';
    } else {
        memcpy(parent, path, parent_length);
        parent[parent_length] = '\0';
    }
    *out_parent = parent;
    *out_name = name;
    return 0;
}

static void free_entry_list(entry_list_t *list) {
    if (list == NULL) return;
    for (size_t i = 0; i < list->count; i++) free(list->items[i].name);
    free(list->items);
    list->items = NULL;
    list->count = 0;
    list->capacity = 0;
}

static int compare_entries(const void *left_pointer, const void *right_pointer) {
    const entry_t *left = left_pointer;
    const entry_t *right = right_pointer;
    return strcmp(left->name, right->name);
}

static int append_entry(entry_list_t *list, const char *name, const struct stat *st) {
    if (list->count >= MAX_ENTRIES) return fail_message("source directory has too many entries");
    if (list->count == list->capacity) {
        size_t next_capacity = list->capacity == 0 ? 64 : list->capacity * 2;
        if (next_capacity > MAX_ENTRIES) next_capacity = MAX_ENTRIES;
        entry_t *next = realloc(list->items, next_capacity * sizeof(*next));
        if (next == NULL) return fail_errno("allocate source directory snapshot");
        list->items = next;
        list->capacity = next_capacity;
    }
    list->items[list->count].name = strdup(name);
    if (list->items[list->count].name == NULL) return fail_errno("allocate source entry name");
    list->items[list->count].st = *st;
    list->count++;
    return 0;
}

static int snapshot_directory(int directory_fd, entry_list_t *out) {
    int duplicate = dup(directory_fd);
    if (duplicate < 0) return fail_errno("duplicate source directory descriptor");
    if (lseek(duplicate, 0, SEEK_SET) == (off_t)-1) {
        int saved = errno;
        close(duplicate);
        errno = saved;
        return fail_errno("rewind source directory descriptor");
    }
    DIR *directory = fdopendir(duplicate);
    if (directory == NULL) {
        int saved = errno;
        close(duplicate);
        errno = saved;
        return fail_errno("enumerate source directory");
    }
    errno = 0;
    struct dirent *item = NULL;
    while ((item = readdir(directory)) != NULL) {
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0) continue;
        if (strcmp(item->d_name, ".godot") == 0) continue;
        struct stat st;
        if (fstatat(directory_fd, item->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            int saved = errno;
            closedir(directory);
            errno = saved;
            return fail_errno("stat source entry");
        }
        if (S_ISLNK(st.st_mode)) {
            closedir(directory);
            return fail_message("source symlink is not permitted");
        }
        if (!S_ISREG(st.st_mode) && !S_ISDIR(st.st_mode)) {
            closedir(directory);
            return fail_message("source entry type is not permitted");
        }
        if (append_entry(out, item->d_name, &st) != 0) {
            closedir(directory);
            return -1;
        }
    }
    int saved = errno;
    if (closedir(directory) != 0) {
        if (saved == 0) saved = errno;
        errno = saved;
        return fail_errno("finish source directory enumeration");
    }
    if (saved != 0) {
        errno = saved;
        return fail_errno("read source directory");
    }
    qsort(out->items, out->count, sizeof(*out->items), compare_entries);
    return 0;
}

static bool same_entry(const entry_t *left, const entry_t *right) {
    bool left_directory = S_ISDIR(left->st.st_mode);
    bool right_directory = S_ISDIR(right->st.st_mode);
    return strcmp(left->name, right->name) == 0 && left_directory == right_directory &&
           (uint64_t)left->st.st_dev == (uint64_t)right->st.st_dev &&
           (uint64_t)left->st.st_ino == (uint64_t)right->st.st_ino;
}

static bool same_snapshot(const entry_list_t *left, const entry_list_t *right) {
    if (left->count != right->count) return false;
    for (size_t i = 0; i < left->count; i++) {
        if (!same_entry(&left->items[i], &right->items[i])) return false;
    }
    return true;
}

static int ensure_directory_identity(int descriptor, const struct stat *expected) {
    struct stat actual;
    if (fstat(descriptor, &actual) != 0) return fail_errno("stat opened directory");
    if (!S_ISDIR(actual.st_mode)) return fail_message("opened source entry is not a directory");
    if (expected != NULL && ((uint64_t)actual.st_dev != (uint64_t)expected->st_dev || (uint64_t)actual.st_ino != (uint64_t)expected->st_ino)) return fail_message("source directory identity changed");
    return 0;
}

static int copy_file_bytes(int source_fd, int destination_fd, uint64_t *total_bytes) {
    unsigned char buffer[COPY_BUFFER_SIZE];
    for (;;) {
        ssize_t read_count = read(source_fd, buffer, sizeof(buffer));
        if (read_count == 0) return 0;
        if (read_count < 0) {
            if (errno == EINTR) continue;
            return fail_errno("read source file");
        }
        if ((uint64_t)read_count > MAX_TOTAL_BYTES - *total_bytes) return fail_message("source tree exceeds total byte limit");
        ssize_t written = 0;
        while (written < read_count) {
            ssize_t write_count = write(destination_fd, buffer + written, (size_t)(read_count - written));
            if (write_count < 0) {
                if (errno == EINTR) continue;
                return fail_errno("write staged file");
            }
            if (write_count == 0) return fail_message("staged file write made no progress");
            written += write_count;
        }
        *total_bytes += (uint64_t)read_count;
    }
}

static int copy_file_at(int source_directory_fd, int destination_directory_fd, const entry_t *expected, uint64_t *total_bytes) {
    int source_fd = openat(source_directory_fd, expected->name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (source_fd < 0) return fail_errno("open source file");
    struct stat source_stat;
    if (fstat(source_fd, &source_stat) != 0) {
        int saved = errno;
        close(source_fd);
        errno = saved;
        return fail_errno("stat opened source file");
    }
    if (!S_ISREG(source_stat.st_mode) || (uint64_t)source_stat.st_dev != (uint64_t)expected->st.st_dev || (uint64_t)source_stat.st_ino != (uint64_t)expected->st.st_ino) {
        close(source_fd);
        return fail_message("source file identity changed");
    }
    int destination_fd = openat(destination_directory_fd, expected->name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (destination_fd < 0) {
        int saved = errno;
        close(source_fd);
        errno = saved;
        return fail_errno("create staged file");
    }
    int result = 0;
    if (fchmod(destination_fd, 0600) != 0) result = fail_errno("set staged file mode");
    if (result == 0) result = copy_file_bytes(source_fd, destination_fd, total_bytes);
    struct stat final_source_stat;
    if (result == 0 && fstat(source_fd, &final_source_stat) != 0) result = fail_errno("final stat source file");
    if (result == 0 && ((uint64_t)final_source_stat.st_dev != (uint64_t)expected->st.st_dev || (uint64_t)final_source_stat.st_ino != (uint64_t)expected->st.st_ino || !S_ISREG(final_source_stat.st_mode))) result = fail_message("source file identity changed during copy");
    int saved = errno;
    if (close(destination_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close staged file");
    }
    if (close(source_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close source file");
    }
    return result;
}

static int copy_directory_at(int source_directory_fd, int destination_directory_fd, uint64_t *total_bytes);

static int copy_directory_entry(int source_directory_fd, int destination_directory_fd, const entry_t *expected, uint64_t *total_bytes) {
    int source_fd = openat(source_directory_fd, expected->name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (source_fd < 0) return fail_errno("open source directory");
    if (ensure_directory_identity(source_fd, &expected->st) != 0) {
        close(source_fd);
        return -1;
    }
    if (mkdirat(destination_directory_fd, expected->name, 0700) != 0) {
        int saved = errno;
        close(source_fd);
        errno = saved;
        return fail_errno("create staged directory");
    }
    int destination_fd = openat(destination_directory_fd, expected->name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (destination_fd < 0) {
        int saved = errno;
        close(source_fd);
        errno = saved;
        return fail_errno("open staged directory");
    }
    int result = 0;
    if (fchmod(destination_fd, 0700) != 0) result = fail_errno("set staged directory mode");
    if (result == 0) result = copy_directory_at(source_fd, destination_fd, total_bytes);
    int saved = errno;
    if (close(destination_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close staged directory");
    }
    if (close(source_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close source directory");
    }
    return result;
}

static int copy_directory_at(int source_directory_fd, int destination_directory_fd, uint64_t *total_bytes) {
    entry_list_t before = {0};
    entry_list_t after = {0};
    if (ensure_directory_identity(source_directory_fd, NULL) != 0) {
        free_entry_list(&before);
        return -1;
    }
    if (snapshot_directory(source_directory_fd, &before) != 0) goto failed;
    for (size_t i = 0; i < before.count; i++) {
        int result = S_ISDIR(before.items[i].st.st_mode)
            ? copy_directory_entry(source_directory_fd, destination_directory_fd, &before.items[i], total_bytes)
            : copy_file_at(source_directory_fd, destination_directory_fd, &before.items[i], total_bytes);
        if (result != 0) goto failed;
    }
    if (snapshot_directory(source_directory_fd, &after) != 0) goto failed;
    if (!same_snapshot(&before, &after)) {
        fail_message("source directory changed during copy");
        goto failed;
    }
    free_entry_list(&before);
    free_entry_list(&after);
    return 0;
failed:
    free_entry_list(&before);
    free_entry_list(&after);
    return -1;
}

static int ensure_destination_empty(int destination_fd) {
    int duplicate = dup(destination_fd);
    if (duplicate < 0) return fail_errno("duplicate staged project descriptor");
    DIR *directory = fdopendir(duplicate);
    if (directory == NULL) {
        int saved = errno;
        close(duplicate);
        errno = saved;
        return fail_errno("enumerate staged project");
    }
    errno = 0;
    struct dirent *item = NULL;
    while ((item = readdir(directory)) != NULL) {
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0) continue;
        closedir(directory);
        return fail_message("staged project destination is not empty");
    }
    int saved = errno;
    if (closedir(directory) != 0) {
        if (saved == 0) saved = errno;
        errno = saved;
        return fail_errno("finish staged project enumeration");
    }
    if (saved != 0) {
        errno = saved;
        return fail_errno("read staged project");
    }
    return 0;
}

static int create_runtime_metadata_directory(int destination_fd) {
    if (mkdirat(destination_fd, ".godot", 0700) != 0) return fail_errno("create staged metadata directory");
    int metadata_fd = openat(destination_fd, ".godot", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (metadata_fd < 0) return fail_errno("open staged metadata directory");
    struct stat metadata_stat;
    int result = 0;
    if (fstat(metadata_fd, &metadata_stat) != 0) result = fail_errno("stat staged metadata directory");
    else if (!S_ISDIR(metadata_stat.st_mode)) result = fail_message("staged metadata entry is not a directory");
    if (result == 0 && fchmod(metadata_fd, 0700) != 0) result = fail_errno("set staged metadata directory mode");
    int saved = errno;
    if (close(metadata_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close staged metadata directory");
    }
    return result;
}

static int verify_source_project(int source_root_fd, identity_t expected_project) {
    int project_fd = openat(source_root_fd, "project.godot", O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (project_fd < 0) return fail_errno("open source project marker");
    struct stat project_stat;
    int result = 0;
    if (fstat(project_fd, &project_stat) != 0) result = fail_errno("stat source project marker");
    else if (!S_ISREG(project_stat.st_mode) || !identity_matches(&project_stat, expected_project)) result = fail_message("source project identity changed");
    int saved = errno;
    if (close(project_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close source project marker");
    }
    return result;
}

static int verify_source_root(int source_root_fd, identity_t expected_root, identity_t expected_project) {
    struct stat source_stat;
    if (fstat(source_root_fd, &source_stat) != 0) return fail_errno("stat source root");
    if (!S_ISDIR(source_stat.st_mode) || !identity_matches(&source_stat, expected_root)) return fail_message("source root identity changed");
    return verify_source_project(source_root_fd, expected_project);
}

static int verify_source_root_path(const char *source_root_path, identity_t expected_root, identity_t expected_project) {
    int source_root_fd = open_absolute_directory(source_root_path);
    if (source_root_fd < 0) return -1;
    int result = verify_source_root(source_root_fd, expected_root, expected_project);
    int saved = errno;
    if (close(source_root_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close source root verification descriptor");
    }
    return result;
}

static int verify_stage_destination_path(const char *stage_project_path, identity_t expected_parent, identity_t expected_project) {
    char *parent_path = NULL;
    char *stage_name = NULL;
    if (derive_parent_path(stage_project_path, &parent_path, &stage_name) != 0) return -1;
    int parent_fd = open_absolute_directory(parent_path);
    if (parent_fd < 0) {
        free(parent_path);
        free(stage_name);
        return -1;
    }
    struct stat parent_stat;
    int result = 0;
    if (fstat(parent_fd, &parent_stat) != 0) result = fail_errno("stat staged parent verification descriptor");
    else if (!S_ISDIR(parent_stat.st_mode) || !identity_matches(&parent_stat, expected_parent)) result = fail_message("staged parent identity changed");
    int project_fd = -1;
    if (result == 0) {
        project_fd = openat(parent_fd, stage_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (project_fd < 0) result = fail_errno("open staged project verification descriptor");
    }
    if (result == 0) {
        struct stat project_stat;
        if (fstat(project_fd, &project_stat) != 0) result = fail_errno("stat staged project verification descriptor");
        else if (!S_ISDIR(project_stat.st_mode) || !identity_matches(&project_stat, expected_project)) result = fail_message("staged project identity changed");
    }
    int saved = errno;
    if (project_fd >= 0 && close(project_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close staged project verification descriptor");
    }
    if (close(parent_fd) != 0 && result == 0) {
        errno = saved;
        result = fail_errno("close staged parent verification descriptor");
    }
    free(parent_path);
    free(stage_name);
    return result;
}

static int run_copy(const char *source_root_path, const char *stage_project_path, identity_t source_root_identity, identity_t source_project_identity, identity_t stage_parent_identity, identity_t stage_project_identity) {
    int source_root_fd = -1;
    int stage_parent_fd = -1;
    int stage_project_fd = -1;
    char *stage_parent_path = NULL;
    char *stage_name = NULL;
    int result = -1;
    uint64_t total_bytes = 0;

    source_root_fd = open_absolute_directory(source_root_path);
    if (source_root_fd < 0) goto cleanup;
    if (verify_source_root(source_root_fd, source_root_identity, source_project_identity) != 0) goto cleanup;

    if (derive_parent_path(stage_project_path, &stage_parent_path, &stage_name) != 0) goto cleanup;
    stage_parent_fd = open_absolute_directory(stage_parent_path);
    if (stage_parent_fd < 0) goto cleanup;
    struct stat stage_parent_stat;
    if (fstat(stage_parent_fd, &stage_parent_stat) != 0) {
        fail_errno("stat staged parent");
        goto cleanup;
    }
    if (!S_ISDIR(stage_parent_stat.st_mode) || !identity_matches(&stage_parent_stat, stage_parent_identity)) {
        fail_message("staged parent identity changed");
        goto cleanup;
    }
    stage_project_fd = openat(stage_parent_fd, stage_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (stage_project_fd < 0) {
        fail_errno("open staged project");
        goto cleanup;
    }
    struct stat stage_project_stat;
    if (fstat(stage_project_fd, &stage_project_stat) != 0) {
        fail_errno("stat staged project");
        goto cleanup;
    }
    if (!S_ISDIR(stage_project_stat.st_mode) || !identity_matches(&stage_project_stat, stage_project_identity)) {
        fail_message("staged project identity changed");
        goto cleanup;
    }
    if (fchmod(stage_project_fd, 0700) != 0) {
        fail_errno("set staged project mode");
        goto cleanup;
    }
    if (ensure_destination_empty(stage_project_fd) != 0) goto cleanup;
    if (copy_directory_at(source_root_fd, stage_project_fd, &total_bytes) != 0) goto cleanup;
    if (create_runtime_metadata_directory(stage_project_fd) != 0) goto cleanup;
    if (verify_source_root_path(source_root_path, source_root_identity, source_project_identity) != 0) goto cleanup;
    if (verify_stage_destination_path(stage_project_path, stage_parent_identity, stage_project_identity) != 0) goto cleanup;
    result = 0;
cleanup:
    free(stage_parent_path);
    free(stage_name);
    if (stage_project_fd >= 0 && close(stage_project_fd) != 0 && result == 0) result = fail_errno("close staged project");
    if (stage_parent_fd >= 0 && close(stage_parent_fd) != 0 && result == 0) result = fail_errno("close staged parent");
    if (source_root_fd >= 0 && close(source_root_fd) != 0 && result == 0) result = fail_errno("close source root");
    return result;
}

int main(int argc, char **argv) {
    if (argc != ARG_COUNT + 1) {
        fail_message("invalid argument count");
        return 2;
    }
    if (!is_canonical_absolute_path(argv[1]) || !is_canonical_absolute_path(argv[2])) {
        fail_message("malformed absolute path");
        return 2;
    }
    identity_t source_root_identity;
    identity_t source_project_identity;
    identity_t stage_parent_identity;
    identity_t stage_project_identity;
    if (copy_identity(argv[3], argv[4], &source_root_identity) != 0 ||
        copy_identity(argv[5], argv[6], &source_project_identity) != 0 ||
        copy_identity(argv[7], argv[8], &stage_parent_identity) != 0 ||
        copy_identity(argv[9], argv[10], &stage_project_identity) != 0) {
        fail_message("malformed identity");
        return 2;
    }
    return run_copy(argv[1], argv[2], source_root_identity, source_project_identity, stage_parent_identity, stage_project_identity) == 0 ? 0 : 1;
}
