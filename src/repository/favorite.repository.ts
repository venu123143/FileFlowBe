import db from "@/config/database";
import type { FavoriteCreationAttributes } from "@/models/Favorite.model";
import { AccessLevel } from "@/models/File.model";
import { Op, literal, type Order, type WhereOptions } from "sequelize";

type FavoriteSortBy = 'created_at' | 'name';
type SortOrder = 'ASC' | 'DESC';

type FavoriteListOptions = {
    page: number;
    limit: number;
    search?: string;
    sortBy: FavoriteSortBy;
    sortOrder: SortOrder;
    canAccessAllFiles?: boolean;
};

/**
 * A regular user can favorite and view any non-deleted file they own,
 * any PUBLIC file, or any file actively shared with them (directly or via an ancestor folder).
 * Admins can favorite and view any non-deleted file.
 */
const accessibleFileWhere = (
    userId: string,
    canAccessAllFiles: boolean = false,
    tableAlias: string = 'file'
): WhereOptions => {
    if (canAccessAllFiles) {
        return { deleted_at: null };
    }

    const escapedUserId = db.connection.escape(userId);
    const sharedSubquery = literal(`EXISTS (
        SELECT 1 FROM shares s
        WHERE s.file_id = "${tableAlias}"."id"
          AND s.shared_with_user_id = ${escapedUserId}
          AND (s.expires_at IS NULL OR s.expires_at > NOW())
    )`);

    return {
        deleted_at: null,
        [Op.or]: [
            { owner_id: userId },
            { access_level: AccessLevel.PUBLIC },
            sharedSubquery,
        ],
    };
};

const FILE_FAVORITE_ATTRIBUTES = [
    'id',
    'owner_id',
    'parent_id',
    'name',
    'is_folder',
    'access_level',
    'file_info',
    'description',
    'tags',
    'metadata',
    'last_accessed_at',
    'created_at',
    'updated_at',
] as const;

const favoriteInclude = (userId: string, search?: string, canAccessAllFiles: boolean = false) => ({
    model: db.File,
    as: 'file',
    required: true,
    attributes: [...FILE_FAVORITE_ATTRIBUTES],
    where: {
        ...accessibleFileWhere(userId, canAccessAllFiles, 'file'),
        ...(search ? { name: { [Op.iLike]: `%${search}%` } } : {}),
    },
});

const findAccessibleFileById = async (fileId: string, userId: string, canAccessAllFiles: boolean = false) => {
    return db.File.findOne({
        where: {
            id: fileId,
            ...accessibleFileWhere(userId, canAccessAllFiles, 'File'),
        },
        attributes: [...FILE_FAVORITE_ATTRIBUTES],
    });
};

const findAccessibleFileByStoragePath = async (storagePath: string, userId: string, canAccessAllFiles: boolean = false) => {
    return db.File.findOne({
        where: {
            ...accessibleFileWhere(userId, canAccessAllFiles, 'File'),
            [Op.and]: [literal(`"File"."file_info"->>'storage_path' = ${db.connection.escape(storagePath)}`)],
        },
        attributes: [...FILE_FAVORITE_ATTRIBUTES],
    });
};

const createFavorite = async (favorite: FavoriteCreationAttributes) => {
    return db.Favorite.create(favorite);
};

const getFavorites = async (userId: string, options: FavoriteListOptions) => {
    const safePage = Math.max(1, Math.trunc(options.page));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(options.limit)));
    const offset = (safePage - 1) * safeLimit;
    const order: Order = options.sortBy === 'name'
        ? [[{ model: db.File, as: 'file' }, 'name', options.sortOrder]]
        : [['created_at', options.sortOrder]];

    const { rows, count } = await db.Favorite.findAndCountAll({
        where: { user_id: userId },
        attributes: ['id', 'user_id', 'file_id', 'created_at'],
        include: [favoriteInclude(userId, options.search, options.canAccessAllFiles)],
        order,
        limit: safeLimit,
        offset,
        distinct: true,
    });

    return {
        favorites: rows,
        metadata: {
            total: count,
            page: safePage,
            limit: safeLimit,
            totalPages: Math.ceil(count / safeLimit),
        },
    };
};

const getFavoriteById = async (favoriteId: string, userId: string, canAccessAllFiles: boolean = false) => {
    return db.Favorite.findOne({
        where: {
            id: favoriteId,
            user_id: userId,
        },
        attributes: ['id', 'user_id', 'file_id', 'created_at'],
        include: [favoriteInclude(userId, undefined, canAccessAllFiles)],
    });
};

const getFavoriteByFileId = async (fileId: string, userId: string, canAccessAllFiles: boolean = false) => {
    return db.Favorite.findOne({
        where: {
            file_id: fileId,
            user_id: userId,
        },
        attributes: ['id', 'user_id', 'file_id', 'created_at'],
        include: [favoriteInclude(userId, undefined, canAccessAllFiles)],
    });
};

const updateFavorite = async (favoriteId: string, userId: string, fileId: string, canAccessAllFiles: boolean = false) => {
    const favorite = await db.Favorite.findOne({
        where: {
            id: favoriteId,
            user_id: userId,
        },
    });

    if (!favorite) {
        return null;
    }

    await favorite.update({ file_id: fileId });
    return getFavoriteById(favoriteId, userId, canAccessAllFiles);
};

const deleteFavorite = async (favoriteId: string, userId: string) => {
    return db.Favorite.destroy({
        where: {
            id: favoriteId,
            user_id: userId,
        },
    });
};

const deleteFavoriteByFileId = async (fileId: string, userId: string) => {
    return db.Favorite.destroy({
        where: {
            file_id: fileId,
            user_id: userId,
        },
    });
};

export default {
    findAccessibleFileById,
    findAccessibleFileByStoragePath,
    createFavorite,
    getFavorites,
    getFavoriteById,
    getFavoriteByFileId,
    updateFavorite,
    deleteFavorite,
    deleteFavoriteByFileId,
};
