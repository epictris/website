// Moss outline queries. Same double-precision predicates as the numpy path,
// without allocating dab x sample x coordinate arrays. Small batches stay
// serial: opening an OpenMP team for each of thousands of dabs costs more.
#include "kernels.h"
#include <algorithm>
#include <cmath>
#include <limits>
#include <array>
#include <unordered_map>
#include <vector>

extern "C" void rk_moss_covers(int64_t n, const double* points, int64_t count,
                                const int64_t* which, const double* shapes, uint8_t* out) {
    // shape: centre[3], tangent x[3], tangent y[3], radius, (amplitude,phase)*3.
    for (int64_t i = 0; i < n; ++i) {
        out[i] = 0;
        const double* p = points + 3*i;
        for (int64_t j = 0; j < count; ++j) {
            const double* d = shapes + 16*which[j];
            const double dx = p[0]-d[0], dy = p[1]-d[1], dz = p[2]-d[2];
            const double x = dx*d[3] + dy*d[4] + dz*d[5];
            const double y = dx*d[6] + dy*d[7] + dz*d[8];
            const double rmax = d[9]*(1.0 + std::abs(d[10]) + std::abs(d[12]) + std::abs(d[14]));
            if (x*x + y*y > rmax*rmax*(1.0 + 1e-14)) continue;
            const double angle = std::atan2(y, x);
            double sum = 0;
            for (int k = 0; k < 3; ++k) sum += d[10+2*k]*std::cos((k+1)*angle-d[11+2*k]);
            const double radius = d[9]*(1.0+sum);
            if (std::hypot(x,y)/std::max(radius,1e-9) < 1.0) { out[i] = 1; break; }
        }
    }
}

extern "C" void rk_moss_near2(int64_t n, const double* points, int64_t count,
                               const double* reference, double radius, uint8_t* out) {
    const double limit = radius*radius;
    for (int64_t i = 0; i < n; ++i) {
        out[i] = 0;
        for (int64_t j = 0; j < count; ++j) {
            const double x = points[2*i]-reference[2*j], y = points[2*i+1]-reference[2*j+1];
            if (x*x+y*y < limit) { out[i] = 1; break; }
        }
    }
}

extern "C" void rk_moss_distance3(int64_t n, const double* points, int64_t count,
                                   const double* reference, double* out) {
    for (int64_t i = 0; i < n; ++i) {
        double best = std::numeric_limits<double>::infinity();
        for (int64_t j = 0; j < count; ++j) {
            const double x = points[3*i]-reference[3*j], y = points[3*i+1]-reference[3*j+1],
                         z = points[3*i+2]-reference[3*j+2];
            best = std::min(best,x*x+y*y+z*z);
        }
        out[i] = std::sqrt(best);
    }
}

namespace {
using Cell = std::array<int64_t,3>;
struct CellHash {
    size_t operator()(const Cell& c) const {
        size_t h = 0;
        for (auto v : c) h ^= std::hash<int64_t>{}(v) + size_t(0x9e3779b9) + (h<<6) + (h>>2);
        return h;
    }
};
}

// Surface contour segments, binned by their radius-expanded bounds. A query
// visits just its own cell, not every boundary segment in the moss atlas.
extern "C" void rk_moss_contour_distance(int64_t n, const double* points, const double* normals,
                                         int64_t count, const double* segments, double radius, double* out) {
    std::unordered_map<Cell,std::vector<int64_t>,CellHash> grid;
    for (int64_t j=0; j<count; ++j) {
        const double* s=segments+9*j;
        Cell lo,hi;
        for (int k=0;k<3;++k) {
            lo[k]=int64_t(std::floor((std::min(s[k],s[3+k])-radius)/radius));
            hi[k]=int64_t(std::floor((std::max(s[k],s[3+k])+radius)/radius));
        }
        for (auto x=lo[0];x<=hi[0];++x)
            for (auto y=lo[1];y<=hi[1];++y)
                for (auto z=lo[2];z<=hi[2];++z) grid[{x,y,z}].push_back(j);
    }
    const auto& cells=grid;
    #pragma omp parallel for schedule(static) if(n>10000)
    for (int64_t i=0;i<n;++i) {
        const double* p=points+3*i;
        const double* normal=normals+3*i;
        Cell cell;
        for(int k=0;k<3;++k) cell[k]=int64_t(std::floor(p[k]/radius));
        double best=radius*radius;
        auto found=cells.find(cell);
        if(found!=cells.end()) for(auto j:found->second) {
            const double* s=segments+9*j;
            if(normal[0]*s[6]+normal[1]*s[7]+normal[2]*s[8]<=0.2) continue;
            double ab[3],ap[3],length=0,dot=0;
            for(int k=0;k<3;++k) { ab[k]=s[3+k]-s[k]; ap[k]=p[k]-s[k]; length+=ab[k]*ab[k]; dot+=ap[k]*ab[k]; }
            const double t=length>1e-24?std::clamp(dot/length,0.0,1.0):0.0;
            double distance=0;
            for(int k=0;k<3;++k) { const double d=ap[k]-t*ab[k]; distance+=d*d; }
            best=std::min(best,distance);
        }
        out[i]=std::sqrt(best);
    }
}
